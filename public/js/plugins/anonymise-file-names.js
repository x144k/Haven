// Anonymise File Names: files you pick, paste or drop get a new name before
// they upload, so the original name (which can hold a real name, a date or a
// folder) never leaves your device. The extension stays, so the file still
// opens the same way.

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomName(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => ALPHABET[byte % ALPHABET.length]).join('');
}

function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function newName(file, method, length) {
  const name = String(file?.name || '');
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  const safeExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
  if (method === 'timestamp') return stamp() + safeExt;
  if (method === 'generic') return (String(file?.type || '').startsWith('image/') ? 'image' : 'file') + safeExt;
  return randomName(length) + safeExt;
}

export default {
  id: 'AnonymiseFileNames',
  settings: {
    method: {
      type: 'select', label: 'New name', default: 'random',
      options: [
        { label: 'Random letters', value: 'random' },
        { label: 'Date and time', value: 'timestamp' },
        { label: '"image" or "file"', value: 'generic' },
      ],
    },
    length: { type: 'slider', label: 'Random name length', default: 8, min: 4, max: 32, step: 1 },
  },
  transformFile(file, ctx) {
    if (typeof File !== 'function') return file;
    return new File([file], newName(file, ctx.settings.method, ctx.settings.length), { type: file.type, lastModified: Date.now() });
  },
};
