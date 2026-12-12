/**
 * What a file's declared name and type say about it — read without opening it.
 *
 * Everything here is the sender's claim: the name the client set, the MIME type
 * it declared. None of it proves what the bytes are. What it does show is
 * intent, because a name can be built to deceive and that construction is
 * visible: an installer called "photo.jpg.apk", a right-to-left override that
 * renders "gpj.exe" as "exe.jpg", a run of spaces pushing the real extension
 * off the edge of the screen.
 *
 * Added 2026-12-12. Before that a document reached the pipeline as the word
 * `document`, so an Android installer from a fresh account and a PDF of the
 * timetable were the same thing to every stage.
 */
import type { MessageAttachmentInfo, NormalizedMessage, Signal } from '../types.js'
import { stripInvisible, truncate } from '../text/normalize.js'

/**
 * Files that run code when opened on a phone or a desktop.
 *
 * Android installers first: they are what is actually spread in Telegram chats
 * (fake "photos from the accident", fake delivery notes, fake bank apps).
 * Windows scripts that run on a double click follow. Plain `.js`, `.py` and
 * `.sh` are left out on purpose: they are source code people share in
 * developer chats, and opening one does not run it. So is `.com`: as a file
 * name it is far more often a domain than a DOS program.
 */
const BINARY_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  'apk', 'xapk', 'apks', 'apkm',
  'exe', 'scr', 'pif', 'msi', 'msix', 'appx', 'lnk', 'cpl', 'jar'
])
/** Scripts: text files that a double click runs. */
const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
  'bat', 'cmd', 'vbs', 'vbe', 'jse', 'wsf', 'wsh', 'hta', 'ps1', 'reg'
])

/**
 * MIME types that declare a runnable file whatever its name says. A client
 * sets these from the file's contents or its real extension, so an installer
 * renamed `photo.jpg` still arrives declared as one.
 */
const EXECUTABLE_MIME: ReadonlySet<string> = new Set([
  'application/vnd.android.package-archive',
  'application/x-msdownload', 'application/x-msdos-program', 'application/x-dosexec',
  'application/x-ms-installer', 'application/x-msi', 'application/x-ms-shortcut',
  'application/java-archive', 'application/hta'
])

/** Pages a browser renders, scripts included — the shape of a phishing form. */
const PAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'html', 'htm', 'xhtml', 'shtml', 'mht', 'mhtml', 'svg'
])

const ARCHIVE_EXTENSIONS: ReadonlySet<string> = new Set(['zip', 'rar', '7z'])

/**
 * Extensions that a deceptive double extension borrows: what the victim is
 * meant to believe they are opening.
 */
const DECOY_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'odt',
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp',
  'mp4', 'mov', 'avi', 'mkv', 'mp3', 'wav', 'ogg'
])

/**
 * MIME families a BINARY program has no business declaring. Read only for the
 * binary extensions: a `.bat` or `.ps1` really is text, and a client that
 * sniffs contents declares it `text/plain` honestly. Generic types
 * (`application/octet-stream`, `application/zip`) are absent too: clients send
 * them for anything they do not recognise.
 */
const DECOY_MIME = /^(?:image|video|audio)\/|^text\/plain$|^application\/pdf$/i

/**
 * The two characters that reverse how a name renders: right-to-left and
 * left-to-right override. Not the marks (U+200E/U+200F), embeddings or
 * isolates — those reorder nothing on their own, and they turn up in honest
 * names copied out of right-to-left text or out of apps that wrap a name in
 * isolates (review 2026-12-12: a name wrapped in U+2068/U+2069 was read as a
 * disguise).
 */
const DIRECTION_OVERRIDE = /[\u202D\u202E]/u

/** Every bidi control, for quoting a name with them made visible. */
const BIDI_ANY = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/gu

/**
 * A run of blank space long enough to push the extension out of view: spaces
 * and the blank-looking letters (braille blank, Hangul fillers) that render as
 * nothing. Underscores are not here — `my_backup______.apk` hides nothing.
 */
const PADDED_EXTENSION = /[\s\u2800\u3164\u115F\u1160\uFFA0]{6,}\.[^.\s]{1,8}$/u

/**
 * A password stated in the caption: what an archive needs when its contents are
 * encrypted so that a scanner cannot see inside. Either a separator and a value
 * ("пароль: qwerty"), or a value with a digit in it ("пароль 1234", "password
 * is 1234", "пароль від архіву 1234") — a bare following word is too often
 * prose ("password reset"). `код` is not here: "QR-код:", "код: 200".
 */
const PASSWORD_HINT = new RegExp(
  '(?<![\\p{L}\\p{N}])(?:пароль|пароля|паролю|password|passwd|pwd|şifre|sifre|parola)' +
  '(?:\\s+(?:від|до|от|для|for|is|to|of)(?:\\s+[\\p{L}]+)?)?' +
  '(?:\\s*[:\\-–=]\\s*\\S{2,}|\\s+\\S*\\d\\S*)', 'iu')

export interface FileNameReading {
  /** Lowercased extension after the last dot, or null. */
  extension: string | null
  executable: boolean
  page: boolean
  archive: boolean
  /** Why the name looks built to deceive, or null when it does not. */
  disguise: string | null
}

/**
 * The name as a file manager would use it: format characters dropped (they
 * render as nothing and used to hide the extension from this very reader), and
 * trailing dots and blanks trimmed, which Windows strips too.
 */
const cleanName = (name: string): string =>
  stripInvisible(name).replace(/[\s.\u2800\u3164\u115F\u1160\uFFA0]+$/u, '')

const extensionOf = (clean: string): string | null => {
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return null
  const ext = clean.slice(dot + 1).toLowerCase()
  return /^[\p{L}\p{N}]{1,8}$/u.test(ext) ? ext : null
}

/** The extension before the last one, for `name.pdf.exe`. */
const innerExtensionOf = (clean: string): string | null => {
  const outer = clean.lastIndexOf('.')
  if (outer <= 0) return null
  return extensionOf(clean.slice(0, outer).replace(/\s+$/u, ''))
}

/** Read one file's declared name and type. */
export const readFileName = (file: { name: string | null; mime: string | null }): FileNameReading => {
  const raw = file.name ?? ''
  const clean = cleanName(raw)
  const extension = clean.length > 0 ? extensionOf(clean) : null
  const mime = file.mime?.toLowerCase() ?? null
  const binaryExt = extension !== null && BINARY_EXECUTABLE_EXTENSIONS.has(extension)
  const scriptExt = extension !== null && SCRIPT_EXTENSIONS.has(extension)
  const executableMime = mime !== null && EXECUTABLE_MIME.has(mime)
  const executable = binaryExt || scriptExt || executableMime
  const page = extension !== null && PAGE_EXTENSIONS.has(extension)
  const archive = extension !== null && ARCHIVE_EXTENSIONS.has(extension)

  let disguise: string | null = null
  if (executable || page) {
    const inner = innerExtensionOf(clean)
    if (DIRECTION_OVERRIDE.test(raw)) {
      disguise = 'direction override in the file name'
    } else if (inner !== null && DECOY_EXTENSIONS.has(inner) && (binaryExt || scriptExt || page)) {
      disguise = `double extension .${inner}.${extension}`
    } else if (PADDED_EXTENSION.test(stripInvisible(raw).replace(/[.]+$/u, ''))) {
      disguise = `blank run hiding .${extension}`
    } else if (binaryExt && mime !== null && DECOY_MIME.test(mime)) {
      disguise = `.${extension} declared as ${mime}`
    } else if (executableMime && !binaryExt && !scriptExt && extension !== null) {
      disguise = `a program named .${extension}`
    }
  }
  return { extension, executable, page, archive, disguise }
}

/** What to quote of a file name: control characters made visible, length capped. */
const quoteName = (name: string): string =>
  truncate(name.replace(BIDI_ANY, '\uFFFD'), 60)

const filesOf = (msg: Pick<NormalizedMessage, 'attachments'>): NonNullable<MessageAttachmentInfo['file']>[] =>
  msg.attachments.flatMap((a) => (a.file ? [a.file] : []))

/**
 * Whether a file is risky enough to fetch and look up by hash: something that
 * runs, a page that renders, or a name built to hide what it is. Ordinary
 * documents and media are never downloaded for this. Read off `file`, not the
 * kind: an installer can carry a video attribute and arrive as `video`.
 */
export const fileWorthScanning = (attachment: MessageAttachmentInfo): boolean => {
  if (!attachment.file) return false
  const reading = readFileName(attachment.file)
  return reading.executable || reading.page || reading.disguise !== null
}

/**
 * The file signals of a message, at most one of each — an album of five
 * installers is one fact about the message, not five.
 */
export const extractFileSignals = (msg: Pick<NormalizedMessage, 'attachments' | 'text'>): Signal[] => {
  const signals: Signal[] = []
  let executable: string | null = null
  let page: string | null = null
  let disguised: string | null = null
  let archive: string | null = null
  for (const file of filesOf(msg)) {
    const reading = readFileName(file)
    const shown = file.name !== null ? quoteName(file.name) : `.${reading.extension ?? '?'}`
    if (reading.disguise !== null && disguised === null) disguised = `${shown} (${reading.disguise})`
    if (reading.executable && executable === null) executable = shown
    if (reading.page && page === null) page = shown
    if (reading.archive && archive === null) archive = shown
  }
  if (disguised !== null) signals.push({ name: 'disguised_filename', evidence: disguised })
  if (executable !== null) signals.push({ name: 'executable_file', evidence: executable })
  if (page !== null) signals.push({ name: 'html_attachment', evidence: page })
  if (archive !== null && PASSWORD_HINT.test(msg.text ?? '')) {
    signals.push({ name: 'locked_archive', evidence: `${archive} with a password in the caption` })
  }
  return signals
}
