const fs = require('fs')
const os = require('os')
const path = require('path')

const APP_FOLDER_NAME = 'inboxguaranteed-backend'
const DATA_DIR_ENV = process.env.INBOXGUARANTEED_DATA_DIR || process.env.INBOXGUARANTEED_UPLOADS_DIR || process.env.UPLOADS_DIR

function getPlatformDataRoot() {
  if (DATA_DIR_ENV && DATA_DIR_ENV.trim()) {
    return path.resolve(DATA_DIR_ENV)
  }

  if (process.platform === 'win32') {
    return process.env.APPDATA
      ? path.resolve(process.env.APPDATA)
      : path.join(os.homedir(), 'AppData', 'Roaming')
  }

  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support')
  }

  return path.join(os.homedir(), '.local', 'share')
}

function isDirectoryWritableSync(directory) {
  try {
    fs.mkdirSync(directory, { recursive: true })
    const testFile = path.join(directory, `.write_test_${Date.now()}.tmp`)
    fs.writeFileSync(testFile, 'ok')
    fs.unlinkSync(testFile)
    return true
  } catch (err) {
    return false
  }
}

function getRuntimeDataRoot() {
  if (DATA_DIR_ENV && DATA_DIR_ENV.trim()) {
    return path.resolve(DATA_DIR_ENV)
  }

  if (process.pkg) {
    const exeDir = path.dirname(process.execPath)
    const candidate = path.join(exeDir, APP_FOLDER_NAME)
    if (isDirectoryWritableSync(candidate)) {
      return candidate
    }

    const fallback = path.join(getPlatformDataRoot(), APP_FOLDER_NAME)
    if (isDirectoryWritableSync(fallback)) {
      return fallback
    }

    return candidate
  }

  return path.join(process.cwd(), APP_FOLDER_NAME)
}

function ensureDirectorySync(directory) {
  if (!fs.existsSync(directory)) {
    fs.mkdirSync(directory, { recursive: true })
  }
  return directory
}

function getUploadsDirectory() {
  const root = getRuntimeDataRoot()
  return ensureDirectorySync(path.join(root, 'uploads'))
}

function getAttachmentsDirectory() {
  return ensureDirectorySync(path.join(getUploadsDirectory(), 'email_attachments'))
}

module.exports = {
  getRuntimeDataRoot,
  getUploadsDirectory,
  getAttachmentsDirectory,
}
