import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const name = 'dsh-image-modlens-bridge'

const DEFAULT_LAUNCHER = 'C:\\Users\\admin\\.agents\\skills\\modlens\\scripts\\run.ps1'
const IMAGE_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

/**
 * Run the modlens skill launcher against one saved image and return the
 * parsed analysis JSON. Fails open: any failure resolves { ok:false, error }.
 */
function runModlens ({ launcher, imagePath, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false
    const child = spawn('powershell', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', launcher, '-i', imagePath,
    ], { windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* already gone */ }
      resolve({ ok: false, error: 'timeout' })
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, error: String(err) })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        resolve({ ok: false, error: 'exit ' + code + (stderr ? ': ' + stderr.trim().slice(0, 500) : '') })
        return
      }
      try {
        resolve({ ok: true, data: JSON.parse(stdout) })
      } catch (err) {
        resolve({ ok: false, error: 'bad-json: ' + String(err) + ' stdout=' + stdout.slice(0, 300) })
      }
    })
  })
}

/**
 * Render the modlens result into a compact text evidence block the text-only
 * model can reason over. Every field is optional so a partial result still
 * carries what was recovered.
 */
function evidenceText (data, savedPath) {
  const result = data?.result ?? {}
  const meta = data?.meta ?? {}
  const parts = []
  parts.push('The user uploaded an image. This model route is text-only, so the image was saved and analyzed by modlens (external vision provider).')
  parts.push('Saved image path: ' + savedPath)
  if (data?.provider) parts.push('Vision provider: ' + data.provider + (meta?.model ? ' / ' + meta.model : ''))
  if (result.summary) parts.push('Summary: ' + result.summary)
  if (result.ocr?.full_text) parts.push('OCR full text:\n' + result.ocr.full_text)
  if (result.layout?.regions?.length) {
    const regions = result.layout.regions
      .map((r) => {
        const label = r.type || 'region'
        return (r.reading_order != null ? r.reading_order + ': ' : '') + label + (r.text ? ': ' + r.text : '')
      })
      .join('\n')
    parts.push('Layout regions:\n' + regions)
  }
  if (result.semantics) {
    try {
      parts.push('Semantics: ' + JSON.stringify(result.semantics))
    } catch { /* non-serializable, skip */ }
  }
  if (result.uncertainty?.length) parts.push('Uncertainty: ' + result.uncertainty.join('; '))
  return parts.join('\n\n')
}

/** Whether the exact resolved route declares image input explicitly. */
async function routeAcceptsImage (ctx, agent, signal) {
  try {
    const routed = agent.session.requestHeader?.()?.config
    const provider = routed?.provider ?? agent.options.provider
    const model = routed?.model ?? agent.options.model
    const llm = ctx.get('llm')
    if (provider === undefined || model === undefined || llm === undefined) return true // unknown: do not interfere
    const info = await llm.resolveModelInfo(provider, model, signal)
    if (info.inputModalities === undefined) return true // unknown: do not interfere
    return info.inputModalities.includes('image')
  } catch {
    return true // fail open: never block a request because of our checks
  }
}

export function apply (ctx, config = {}) {
  if (config.enabled === false) return
  const launcher = config.launcher || process.env.MODLENS_LAUNCHER || DEFAULT_LAUNCHER
  const saveDirName = config.saveDirName || '.dsh_images'
  const timeoutMs = config.modlensTimeoutMs ?? 180000

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'enter' || signal?.aborted || step !== 1) return decision
    // Only touch messages that actually carry images.
    const hasImage = decision.messages.some((m) => m.content.some((b) => b.type === 'image'))
    if (!hasImage) return decision
    // Text-only routes only: vision-capable routes keep the native image path.
    const acceptsImage = await routeAcceptsImage(ctx, agent, signal)
    if (acceptsImage) return decision

    const attachments = ctx.get('attachments')
    if (attachments === undefined) return decision
    const baseDir = agent.session.cwd || process.cwd()
    const saveDir = path.join(baseDir, saveDirName)
    const messages = []
    for (const message of decision.messages) {
      if (!message.content.some((b) => b.type === 'image')) {
        messages.push(message)
        continue
      }
      const blocks = []
      for (const block of message.content) {
        if (block.type !== 'image') {
          blocks.push(block)
          continue
        }
        const ref = block.attachment
        const ext = IMAGE_EXT[ref.mediaType] || '.img'
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const savedPath = path.join(saveDir, 'upload-' + stamp + '-' + String(ref.attachmentId).slice(0, 8) + ext)
        try {
          await mkdir(saveDir, { recursive: true })
          const stored = await attachments.readImage(ref, signal)
          await writeFile(savedPath, stored.data)
          const analysis = await runModlens({ launcher, imagePath: savedPath, timeoutMs })
          const text = analysis.ok
            ? evidenceText(analysis.data, savedPath)
            : 'The user uploaded an image that this text-only model cannot see directly. ' +
              'The image was saved to ' + savedPath + ' but modlens analysis failed (' + analysis.error + '). ' +
              'Tell the user the image path and that vision analysis is unavailable right now.'
          blocks.push({ type: 'text', text })
        } catch (err) {
          blocks.push({
            type: 'text',
            text: 'The user uploaded an image that this text-only model cannot see directly, and the bridge failed to process it (' +
              String(err && err.message ? err.message : err) + '). The image was not saved.',
          })
        }
      }
      messages.push({ ...message, content: blocks })
    }
    return { ...decision, messages }
  })
}
