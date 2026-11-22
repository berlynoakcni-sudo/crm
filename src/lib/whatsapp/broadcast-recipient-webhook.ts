import type { SupabaseClient } from '@supabase/supabase-js';

import { allowedPredecessors, isRecipientStatus } from '@/lib/broadcast-status';

export const BROADCAST_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecipientStatusFailure {
  code: number;
  title: string;
  details: string | null;
}

export interface RecipientStatusEvent {
  whatsappMessageId: string;
  status: string;
  occurredAt: string;
  failure: RecipientStatusFailure | null;
}

export type RecipientStatusOutcome = 'updated' | 'skipped' | 'error';

function failureMessage(failure: RecipientStatusFailure): string {
  return (
    `[${failure.code}] ${failure.title}` +
    (failure.details ? `: ${failure.details}` : '')
  );
}

export async function applyBroadcastRecipientStatus(
  db: SupabaseClient,
  event: RecipientStatusEvent
): Promise<RecipientStatusOutcome> {
  const status = event.status === 'seen' ? 'read' : event.status;
  if (!isRecipientStatus(status)) return 'skipped';
  const predecessors = allowedPredecessors(status);
  if (predecessors.length === 0) return 'skipped';

  const update: Record<string, unknown> = { status };
  if (status === 'sent') update.sent_at = event.occurredAt;
  if (status === 'delivered') update.delivered_at = event.occurredAt;
  if (status === 'read') update.read_at = event.occurredAt;
  if (event.failure) update.error_message = failureMessage(event.failure);

  const { data, error } = await db
    .from('broadcast_recipients')
    .update(update)
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .in('status', predecessors)
    .select('id, broadcast_id');

  if (error) {
    
    console.error('Error updating broadcast recipient status:', error);
    return 'error';
  }

  if (data && data.length > 0) {
    const bid = (data[0] as { broadcast_id?: string }).broadcast_id;
    if (bid && typeof (db as any).rpc === 'function') {
      void (db as any).rpc('recompute_broadcast_counts', { bid }).catch(() => {});
    }
    return 'updated';
  }

  return 'skipped';
}

interface LatestBroadcastRecipient {
  id: string;
  status: string;
  sent_at: string | null;
  broadcast_id?: string;
}

export function isReplyAttributable(
  recipient: LatestBroadcastRecipient,
  now: Date
): boolean {
  if (!isRecipientStatus(recipient.status)) return false;
  if (!allowedPredecessors('replied').includes(recipient.status)) return false;
  if (!recipient.sent_at) return false;
  const sentAt = Date.parse(recipient.sent_at);
  if (Number.isNaN(sentAt)) return false;
  return now.getTime() - sentAt <= BROADCAST_REPLY_WINDOW_MS;
}

export async function flagBroadcastReply(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<RecipientStatusOutcome> {
  const { data: rows, error } = await db
    .from('broadcast_recipients')
    .select('id, status, sent_at, broadcast_id, broadcasts!inner(account_id)')
    .eq('contact_id', contactId)
    .eq('broadcasts.account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(1);

  if (error) {
    console.error('Error fetching latest broadcast recipient:', error);
    return 'error';
  }
  const latest = (rows?.[0] ?? null) as LatestBroadcastRecipient | null;
  if (!latest || !isReplyAttributable(latest, now)) return 'skipped';

  const { data: updated, error: updateError } = await db
    .from('broadcast_recipients')
    .update({ status: 'replied', replied_at: now.toISOString() })
    .eq('id', latest.id)
    .in('status', allowedPredecessors('replied'))
    .select('id, broadcast_id');

  if (updateError) {
    console.error('Error marking broadcast recipient replied:', updateError);
    return 'error';
  }

  if (updated && updated.length > 0) {
    const bid = (updated[0] as { broadcast_id?: string }).broadcast_id || latest.broadcast_id;
    if (bid && typeof (db as any).rpc === 'function') {
      void (db as any).rpc('recompute_broadcast_counts', { bid }).catch(() => {});
    }
    return 'updated';
  }

  return 'skipped';
}
