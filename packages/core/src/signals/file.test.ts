import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { MessageAttachmentInfo } from '../types.js'
import { extractFileSignals, fileWorthScanning, readFileName } from './file.js'
import { hasDecisiveSignal, mayRemoveSender } from '../score.js'

const doc = (name: string | null, mime: string | null = null): MessageAttachmentInfo =>
  ({ kind: 'document', fileUniqueId: 'u', file: { name, mime, size: 1000 } })

const names = (attachments: MessageAttachmentInfo[], text = ''): string[] =>
  extractFileSignals({ attachments, text }).map((s) => s.name)

describe('readFileName', () => {
  it('reads the extension case-insensitively and ignores trailing dots and spaces', () => {
    expect(readFileName({ name: 'Photo.APK', mime: null }).extension).toBe('apk')
    expect(readFileName({ name: 'setup.exe. ', mime: null }).extension).toBe('exe')
    expect(readFileName({ name: 'README', mime: null }).extension).toBeNull()
    expect(readFileName({ name: '.bashrc', mime: null }).extension).toBeNull()
  })

  it('knows installers and double-click scripts, not source files', () => {
    for (const n of ['a.apk', 'a.exe', 'a.scr', 'a.lnk', 'a.hta', 'a.vbs', 'a.jar', 'a.msi']) {
      expect(readFileName({ name: n, mime: null }).executable, n).toBe(true)
    }
    for (const n of ['a.js', 'a.py', 'a.sh', 'a.pdf', 'a.docx', 'a.zip']) {
      expect(readFileName({ name: n, mime: null }).executable, n).toBe(false)
    }
  })

  it('names the disguise: decoy inner extension, padding, a picture MIME, a direction override', () => {
    expect(readFileName({ name: 'scan.pdf.exe', mime: null }).disguise).toMatch(/double extension \.pdf\.exe/)
    expect(readFileName({ name: 'photo.jpg .apk', mime: null }).disguise).toMatch(/double extension/)
    expect(readFileName({ name: 'invoice          .scr', mime: null }).disguise).toMatch(/blank run/)
    expect(readFileName({ name: 'image.apk', mime: 'image/jpeg' }).disguise).toMatch(/declared as image\/jpeg/)
    expect(readFileName({ name: 'report\u202Efdp.exe', mime: null }).disguise).toMatch(/direction override/)
  })

  it('does not call an honest name a disguise', () => {
    expect(readFileName({ name: 'app-release.apk', mime: 'application/vnd.android.package-archive' }).disguise).toBeNull()
    expect(readFileName({ name: 'archive.tar.gz', mime: null }).disguise).toBeNull()
    expect(readFileName({ name: 'v1.2.3.apk', mime: null }).disguise).toBeNull()
    expect(readFileName({ name: 'photo.jpg', mime: 'image/jpeg' }).disguise).toBeNull()
    expect(readFileName({ name: 'my  report.pdf', mime: null }).disguise).toBeNull()
  })

  it('never throws and never calls a non-runnable extension executable (property)', () => {
    fc.assert(fc.property(fc.string(), fc.option(fc.string()), (name, mime) => {
      const r = readFileName({ name, mime })
      if (r.extension === null) expect(r.executable).toBe(false)
    }))
  })
})

describe('extractFileSignals', () => {
  it('raises executable_file with the name as evidence', () => {
    const s = extractFileSignals({ attachments: [doc('Фото з ДТП.apk')], text: '' })
    expect(s).toEqual([{ name: 'executable_file', evidence: 'Фото з ДТП.apk' }])
  })

  it('raises disguised_filename beside executable_file', () => {
    expect(names([doc('накладна.pdf.apk')])).toEqual(['disguised_filename', 'executable_file'])
  })

  it('makes a direction override visible in the evidence', () => {
    const s = extractFileSignals({ attachments: [doc('doc\u202Egpj.exe')], text: '' })
    expect(s[0]?.evidence).not.toMatch(/\u202E/)
  })

  it('raises html_attachment for a page sent as a file', () => {
    expect(names([doc('login.html')])).toEqual(['html_attachment'])
    expect(names([doc('logo.svg')])).toEqual(['html_attachment'])
  })

  it('raises locked_archive only when the caption states a password', () => {
    expect(names([doc('docs.zip')], 'пароль: 1234')).toEqual(['locked_archive'])
    expect(names([doc('docs.rar')], 'Password - qwerty')).toEqual(['locked_archive'])
    expect(names([doc('docs.zip')], 'ось документи')).toEqual([])
    expect(names([doc('report.pdf')], 'пароль: 1234')).toEqual([])
  })

  it('says each fact once for an album of installers', () => {
    expect(names([doc('a.apk'), doc('b.apk'), doc('c.apk')])).toEqual(['executable_file'])
  })

  it('reads nothing into a document without a declared name, or into media', () => {
    expect(names([doc(null, 'application/pdf')])).toEqual([])
    expect(names([{ kind: 'photo', fileUniqueId: 'p' }])).toEqual([])
    expect(names([doc('timetable.pdf', 'application/pdf')])).toEqual([])
  })
})

describe('file signals and the enforcement bars', () => {
  it('an installer alone may take the message down, not the person', () => {
    const s = [{ name: 'executable_file' as const }]
    expect(hasDecisiveSignal(s)).toBe(true)
    expect(mayRemoveSender(s)).toBe(false)
  })

  it('a known malware hash alone clears both bars', () => {
    const s = [{ name: 'malware_file' as const }]
    expect(hasDecisiveSignal(s)).toBe(true)
    expect(mayRemoveSender(s)).toBe(true)
  })

  it('three readings of one file do not add past the group ceiling', async () => {
    const { contentEvidence } = await import('../score.js')
    const all = contentEvidence([
      { name: 'executable_file' }, { name: 'disguised_filename' }, { name: 'malware_file' }
    ])
    expect(all.total).toBe(3.5)
  })
})

describe('fileWorthScanning', () => {
  it('fetches only what runs, renders or hides', () => {
    expect(fileWorthScanning(doc('a.apk'))).toBe(true)
    expect(fileWorthScanning(doc('a.html'))).toBe(true)
    expect(fileWorthScanning(doc('a\u202Egpj.apk'))).toBe(true)
    expect(fileWorthScanning(doc('a\u202Etxt.pdf'))).toBe(false)
    expect(fileWorthScanning(doc('a.pdf'))).toBe(false)
    expect(fileWorthScanning(doc('a.zip'))).toBe(false)
    expect(fileWorthScanning({ kind: 'photo', fileUniqueId: 'p' })).toBe(false)
  })
})

describe('review 2026-12-12: what is and is not a disguise', () => {
  const disguise = (name: string, mime: string | null = null) => readFileName({ name, mime }).disguise

  it('bidi marks and isolates in an honest name are not a disguise, nor a reason to scan', () => {
    expect(disguise('\u200Eрозклад.pdf')).toBeNull()
    expect(disguise('\u2068Іван\u2069 — резюме.pdf')).toBeNull()
    expect(fileWorthScanning(doc('\u2068Іван\u2069 — резюме.pdf'))).toBe(false)
  })

  it('an override is a disguise only over something that runs', () => {
    expect(disguise('photo\u202Egpj.apk')).toMatch(/direction override/)
    expect(disguise('notes\u202Etxt.pdf')).toBeNull()
  })

  it('a script declared as text is honest', () => {
    expect(disguise('build.cmd', 'text/plain')).toBeNull()
    expect(disguise('setup.ps1', 'text/plain')).toBeNull()
    expect(disguise('photo.apk', 'text/plain')).toMatch(/declared as text\/plain/)
  })

  it('an invisible character after the extension does not hide it', () => {
    const r = readFileName({ name: 'photo.jpg.apk\u200B', mime: null })
    expect(r.extension).toBe('apk')
    expect(r.disguise).toMatch(/double extension/)
  })

  it('an installer MIME makes a file executable whatever its name', () => {
    const r = readFileName({ name: 'photo.jpg', mime: 'application/vnd.android.package-archive' })
    expect(r.executable).toBe(true)
    expect(r.disguise).toMatch(/a program named \.jpg/)
    expect(readFileName({ name: null, mime: 'application/vnd.android.package-archive' }).executable).toBe(true)
  })

  it('padding: blank letters count, underscores do not, a trailing dot does not defeat it', () => {
    expect(disguise('my_backup______.apk')).toBeNull()
    expect(disguise('Invoice          .exe.')).toMatch(/blank run/)
    expect(disguise('Invoice\u2800\u2800\u2800\u2800\u2800\u2800.exe')).toMatch(/blank run/)
  })

  it('a domain as a file name is not a program', () => {
    expect(readFileName({ name: 'example.com', mime: null }).executable).toBe(false)
  })
})

describe('review 2026-12-12: the password in a caption', () => {
  const locked = (text: string) => names([doc('docs.zip')], text).includes('locked_archive')

  it('finds the forms that were missed', () => {
    for (const t of ['пароль 1234', 'Пароль от архива 1234', 'password is 1234', 'şifre: 1234', 'Пароль: qwerty']) {
      expect(locked(t), t).toBe(true)
    }
  })

  it('does not read prose and codes as a password', () => {
    for (const t of ['вихідний код - дивіться main.py', 'QR-код: тут', 'код: 200 OK',
      'pass-through proxy config', 'password reset instructions', 'пароль не потрібен']) {
      expect(locked(t), t).toBe(false)
    }
  })
})

describe('file signals read every file, not only those filed as documents', () => {
  it('an installer that Telegram filed as video still raises executable_file', () => {
    const video: MessageAttachmentInfo = {
      kind: 'video', fileUniqueId: 'v', file: { name: 'clip.apk', mime: 'video/mp4', size: 1 }
    }
    expect(names([video])).toEqual(['disguised_filename', 'executable_file'])
  })
})
