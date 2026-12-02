// Lifecycle Activity Log: on-page diagnostic timeline and Markdown report
// formatter for Chromium bug reports.

import { debugLog, escapeHtml } from './util.js';

export const lifecycleEvents = [];

// Cached navigator.userAgentData high-entropy values (Windows 10 vs 11 build,
// CPU architecture/bitness, and full browser version).
export let highEntropyEnv = null;

function omitDeviceIds(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const copy = structuredClone(obj);
  delete copy.deviceId;
  delete copy.groupId;
  return copy;
}

/**
 * Formats JSON with 2-space indentation while keeping primitive arrays and
 * short leaf objects (e.g. { "max": 2, "min": 1 }) on a single line.
 */
function formatCompactJson(value, indent = 0) {
  const pad = ' '.repeat(indent);
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (value.every(v => v === null || typeof v !== 'object')) {
      return `[${value.map(v => JSON.stringify(v)).join(', ')}]`;
    }
    const items = value.map(v => `${' '.repeat(indent + 2)}${formatCompactJson(v, indent + 2)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  const allPrimitive = entries.every(([, v]) => v === null || typeof v !== 'object');
  if (allPrimitive && indent > 0) {
    const inline = `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }`;
    if (inline.length <= 88) return inline;
  }
  const innerPad = ' '.repeat(indent + 2);
  const rows = entries.map(([k, v]) => `${innerPad}${JSON.stringify(k)}: ${formatCompactJson(v, indent + 2)}`);
  return `{\n${rows.join(',\n')}\n${pad}}`;
}

/**
 * Appends an event to the Lifecycle Activity Log.
 * @param {string} category
 * @param {string} message
 * @param {'info'|'success'|'warning'|'error'} [level='info']
 * @param {Object|null} [data=null] Optional structured diagnostic details.
 */
export function logLifecycleEvent(category, message, level = 'info', data = null) {
  const now = new Date();
  const tMs = Math.round(performance.now() * 10) / 10;
  const timeStr = now.toTimeString().split(' ')[0] + '.' + String(now.getMilliseconds()).padStart(3, '0');
  const relSec = `+${(tMs / 1000).toFixed(3)}s`;
  const entry = {
    seq: lifecycleEvents.length + 1,
    tMs,
    relSec,
    isoTime: now.toISOString(),
    time: timeStr,
    category,
    message,
    level,
  };
  if (data !== null && data !== undefined) {
    entry.data = data;
  }
  lifecycleEvents.push(entry);

  const logContainer = document.getElementById('lifecycle-events-log');
  const countSpan = document.getElementById('lifecycle-events-count');

  if (countSpan) {
    countSpan.textContent = `${lifecycleEvents.length} event${lifecycleEvents.length !== 1 ? 's' : ''}`;
  }

  if (logContainer) {
    const line = document.createElement('div');
    line.className = `lifecycle-event-line event-${level}`;

    let marker = '';
    if (level === 'error') marker = '<span class="event-marker">⛔</span>';
    else if (level === 'warning') marker = '<span class="event-marker">⚠️</span>';
    else if (level === 'success') marker = '<span class="event-marker">✅</span>';

    let detailHtml = '';
    if (data && typeof data === 'object' && Object.keys(data).length > 0) {
      detailHtml = ` <span class="event-data">${escapeHtml(JSON.stringify(data))}</span>`;
    }

    line.innerHTML =
      `${marker}<span class="event-timestamp">[${timeStr} ${relSec}]</span> ` +
      `<strong>${escapeHtml(category)}:</strong> ${escapeHtml(message)}${detailHtml}`;
    logContainer.appendChild(line);
    logContainer.scrollTop = logContainer.scrollHeight;
  }
  debugLog(`[Lifecycle] [${level.toUpperCase()}] ${timeStr} (${relSec}) [${category}] ${message}`, data || '');
}

/**
 * Collects Chromium Client Hints high-entropy platform details when supported.
 * Distinguishes Windows 11 (platformVersion major >= 13) from Windows 10 and
 * captures CPU architecture (x86 vs arm) and full browser version.
 */
export async function collectHighEntropyEnv() {
  if (highEntropyEnv) return highEntropyEnv;
  if (!navigator.userAgentData || typeof navigator.userAgentData.getHighEntropyValues !== 'function') {
    return null;
  }
  try {
    const hints = await navigator.userAgentData.getHighEntropyValues([
      'architecture',
      'bitness',
      'fullVersionList',
      'model',
      'platform',
      'platformVersion',
      'uaFullVersion',
    ]);
    let osDetail = hints.platform || '';
    if (hints.platform === 'Windows' && hints.platformVersion) {
      const major = parseInt(hints.platformVersion.split('.')[0], 10);
      if (!Number.isNaN(major) && major > 0) {
        osDetail = `${major >= 13 ? 'Windows 11' : 'Windows 10'} (platformVersion ${hints.platformVersion})`;
      }
    } else if (hints.platformVersion) {
      osDetail = `${hints.platform} ${hints.platformVersion}`;
    }
    const arch = [hints.architecture, hints.bitness ? `${hints.bitness}-bit` : ''].filter(Boolean).join(' ');
    const fullBrands = Array.isArray(hints.fullVersionList)
      ? hints.fullVersionList
        .filter(b => b.brand && !/Not.?A.?Brand/i.test(b.brand))
        .map(b => `${b.brand} ${b.version}`)
        .join(', ')
      : '';
    highEntropyEnv = {
      osDetail: [osDetail, arch].filter(Boolean).join(', '),
      fullBrands: fullBrands || hints.uaFullVersion || '',
      raw: hints,
    };
    return highEntropyEnv;
  } catch (err) {
    debugLog('getHighEntropyValues failed:', err);
    return null;
  }
}

/**
 * Formats a self-contained Markdown report suitable for pasting into a
 * Chromium bug comment (omitting deviceId and groupId).
 */
export function formatDiagnosticMarkdownReport({
  browser = '',
  os = '',
  permission = 'Unknown',
  hardwareAudio = null,
  requestedOptions = null,
  displaySurface = null,
  audioSignalSummary = null,
  trackProperties = null,
  trackConstraints = null,
  trackSettings = null,
  trackCapabilities = null,
} = {}) {
  const nowIso = new Date().toISOString();
  const errorCount = lifecycleEvents.filter(e => e.level === 'error').length;
  const warnCount = lifecycleEvents.filter(e => e.level === 'warning').length;
  const statusTag = errorCount > 0
    ? `${errorCount} error(s)`
    : (warnCount > 0 ? `${warnCount} warning(s)` : 'ok');

  const lines = [];
  lines.push('<details>');
  lines.push(`<summary>gdm-demo diagnostic report (${nowIso}, ${statusTag})</summary>`);
  lines.push('');
  lines.push('### Environment');
  lines.push('```text');
  lines.push(`Timestamp:            ${nowIso}`);
  lines.push(`Page URL:             ${window.location.href}`);
  lines.push(`Secure Context:       ${window.isSecureContext}`);
  lines.push(`Browser (UA):         ${browser}${os ? ` (${os})` : ''}`);
  if (highEntropyEnv?.fullBrands) {
    lines.push(`Client Hints Brands:  ${highEntropyEnv.fullBrands}`);
  }
  if (highEntropyEnv?.osDetail) {
    lines.push(`OS (Client Hints):    ${highEntropyEnv.osDetail}`);
  }
  lines.push(`User Agent:           ${navigator.userAgent}`);
  lines.push(`Display-Capture Perm: ${permission}`);
  if (hardwareAudio) {
    lines.push(
      `AudioContext Probe:   sampleRate=${hardwareAudio.hwSampleRate}, ` +
      `baseLatency=${hardwareAudio.hwBaseLatency}, ` +
      `outputLatency=${hardwareAudio.hwOutputLatency}, ` +
      `renderQuantum=${hardwareAudio.hwRenderQuantum}`,
    );
  }
  lines.push('```');
  lines.push('');

  lines.push('### Capture & Track State');
  lines.push('```json');
  const captureDump = {};
  if (requestedOptions) captureDump.requestedOptions = requestedOptions;
  if (displaySurface) captureDump.displaySurface = displaySurface;
  if (audioSignalSummary) captureDump.audioSignalSummary = audioSignalSummary;
  if (trackProperties) captureDump.trackProperties = trackProperties;
  if (trackConstraints) captureDump.trackGetConstraints = omitDeviceIds(trackConstraints);
  if (trackSettings) captureDump.trackGetSettings = omitDeviceIds(trackSettings);
  if (trackCapabilities) captureDump.trackGetCapabilities = omitDeviceIds(trackCapabilities);
  lines.push(formatCompactJson(captureDump));
  lines.push('```');
  lines.push('');

  lines.push(`### Lifecycle Activity Log (${lifecycleEvents.length} events)`);
  lines.push('```text');
  for (const e of lifecycleEvents) {
    const lvl = e.level.toUpperCase().padEnd(7);
    const base = `[${e.time} ${e.relSec.padStart(9)}] [${lvl}] [${e.category}] ${e.message}`;
    if (e.data && Object.keys(e.data).length > 0) {
      lines.push(`${base} | ${JSON.stringify(e.data)}`);
    } else {
      lines.push(base);
    }
  }
  lines.push('```');
  lines.push('</details>');
  return lines.join('\n') + '\n';
}
