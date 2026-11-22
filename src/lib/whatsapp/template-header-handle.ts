import { uploadResumableMedia } from '@/lib/whatsapp/meta-api'
import { MEDIA_HEADER_SPECS, isMediaHeaderKind } from '@/lib/whatsapp/media-header-types'
import type { TemplatePayload } from '@/lib/whatsapp/template-validators'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { getT } from '@/lib/i18n/translate'

/**
 * Meta requires an `example.header_handle` (from the Resumable Upload
 * API) to create/edit a template with a media header — IMAGE, VIDEO or
 * DOCUMENT alike. A plain public URL is not accepted at creation time
 * and fails with "Invalid parameter" (#230 for images, #562 for the
 * other two). This helper turns the template's `header_media_url`
 * (whether the user uploaded a file or pasted a link) into a handle and
 * writes it onto the payload, so both the upload path and the legacy URL
 * path actually succeed.
 *
 * No-op unless the header is a media header that has a URL but no handle
 * yet. Accepted formats and size ceilings per kind live in
 * `media-header-types.ts` and mirror Meta's Cloud API media reference.
 */

const t = getT('Validation.templates')

// One message for the SSRF-guard refusal and a genuinely unreachable
// host, across all three media kinds — see the guard comment below.
const unreachableMessage = () => t('headerUrlUnreachable')

export async function ensureMediaHeaderHandle(
  payload: TemplatePayload,
  accessToken: string,
): Promise<void> {
  const kind = payload.header_type
  if (!isMediaHeaderKind(kind)) return
  if (payload.header_handle) return // already have one
  if (!payload.header_media_url) return // validator already requires url-or-handle

  const spec = MEDIA_HEADER_SPECS[kind]

  const appId = process.env.META_APP_ID
  if (!appId) {
    throw new Error(t('metaAppIdRequired'))
  }

  // SSRF guard: `header_media_url` is caller-supplied (any authenticated
  // member can submit a template) and the fetch below happens server-side,
  // so refuse any destination that resolves to a private / loopback /
  // link-local / reserved address. Same guard as the two other
  // outbound-fetch call sites (see lib/webhooks/ssrf.ts).
  // Allow our own Supabase storage host explicitly.
  const rawSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL
  const supabaseHost = rawSupabaseUrl
    ? (() => {
        try {
          return new URL(rawSupabaseUrl).hostname
        } catch {
          return undefined
        }
      })()
    : undefined

  // Fetch the sample bytes (works for our uploaded chat-media URL and for
  // a manually-pasted public link). Safely follow redirects up to 3 hops,
  // validating every hop against the SSRF guard before requesting it.
  const MAX_REDIRECTS = 3
  let currentUrl = payload.header_media_url
  let res: Response | null = null

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const deliverable = supabaseHost
      ? await isDeliverableUrl(currentUrl, { allowPrivateHosts: [supabaseHost] })
      : await isDeliverableUrl(currentUrl)

    if (!deliverable) {
      throw new Error(unreachableMessage())
    }

    try {
      res = await fetch(currentUrl, {
        // Individual requests use redirect: 'manual' so each redirect
        // hop can be checked for SSRF before following.
        redirect: 'manual',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Accept: 'image/*,video/*,application/pdf,*/*',
        },
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      throw new Error(unreachableMessage())
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      if (!location || hop === MAX_REDIRECTS) {
        throw new Error(t('headerUrlStatus', { kind, status: res.status }))
      }
      currentUrl = new URL(location, currentUrl).href
      continue
    }

    break
  }

  if (!res || !res.ok) {
    throw new Error(t('headerUrlStatus', { kind, status: res ? res.status : 500 }))
  }

  const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  if (contentType && !spec.mimeTypes.includes(contentType)) {
    throw new Error(t('headerWrongType', { kind, formats: spec.formats, contentType }))
  }

  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.byteLength === 0) {
    throw new Error(t('headerEmpty', { kind }))
  }
  if (bytes.byteLength > spec.maxBytes) {
    throw new Error(
      t('headerTooLarge', {
        kind,
        size: (bytes.byteLength / 1024 / 1024).toFixed(1),
        max: spec.maxBytes / 1024 / 1024,
      }),
    )
  }

  // A sample served without a Content-Type is assumed to be the kind's
  // most common format (JPEG / MP4 / PDF).
  const mimeType = spec.mimeTypes.includes(contentType) ? contentType : spec.mimeTypes[0]
  const fileName = `header.${spec.extensions[mimeType]}`

  const { handle } = await uploadResumableMedia({
    appId,
    accessToken,
    fileName,
    mimeType,
    bytes,
  })
  payload.header_handle = handle
}
