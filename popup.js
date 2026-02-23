const el = {
  estimatedBpm: document.getElementById('estimatedBpm'),
  effectiveBpm: document.getElementById('effectiveBpm'),
  confidence: document.getElementById('confidence'),
  manualBpm: document.getElementById('manualBpm'),
  applyManual: document.getElementById('applyManual'),
  clearManual: document.getElementById('clearManual'),
  status: document.getElementById('status'),
};

let activeTabId = null;
let state = {
  autoBpm: true,
  estimatedBpm: null,
  confidence: 'n/a',
  manualBpm: null,
  tempoPercent: 0,
  effectiveBpm: null,
};

let isManualInputFocused = false;

async function getActiveTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab found.');
  return tab.id;
}

function setStatus(msg, isError = false) {
  el.status.textContent = msg;
  el.status.style.color = isError ? 'var(--danger)' : 'var(--muted)';
}

function render() {
  el.estimatedBpm.textContent = state.estimatedBpm ? state.estimatedBpm.toFixed(2) : '--';
  el.effectiveBpm.textContent = state.effectiveBpm ? state.effectiveBpm.toFixed(2) : '--';
  el.confidence.textContent = `(${state.confidence || 'n/a'})`;
  if (!isManualInputFocused) el.manualBpm.value = state.manualBpm ?? '';
}

async function sendMessage(type, payload = {}) {
  return chrome.tabs.sendMessage(activeTabId, { type, ...payload });
}

async function refreshState() {
  try {
    const response = await sendMessage('GET_STATE');
    if (response?.ok) {
      state = response.state;
      render();
      setStatus('Connected to tab audio stream.');
    } else {
      setStatus(response?.error || 'Content script unavailable.', true);
    }
  } catch {
    setStatus('Cannot communicate with this tab. Open YouTube/YT Music.', true);
  }
}

async function init() {
  try {
    activeTabId = await getActiveTabId();
    // Force Auto BPM always ON
    await sendMessage('SET_AUTO_BPM', { enabled: true });
    await refreshState();
  } catch (e) {
    setStatus(e.message || 'Initialization failed.', true);
  }
}

el.applyManual.addEventListener('click', async () => {
  try {
    const manualBpm = Number(el.manualBpm.value);
    if (!manualBpm || manualBpm < 40 || manualBpm > 220) {
      throw new Error('Target BPM must be between 40 and 220.');
    }
    const response = await sendMessage('SET_MANUAL_BPM', { manualBpm });
    if (!response?.ok) throw new Error(response?.error || 'Cannot set target BPM.');
    state = response.state;
    render();
    setStatus('Target BPM applied to playback.');
  } catch (err) {
    setStatus(err.message, true);
  }
});

el.clearManual.addEventListener('click', async () => {
  try {
    const response = await sendMessage('CLEAR_MANUAL_BPM');
    if (!response?.ok) throw new Error(response?.error || 'Cannot clear target BPM.');
    state = response.state;
    render();
    setStatus('Target BPM cleared.');
  } catch (err) {
    setStatus(err.message, true);
  }
});

el.manualBpm.addEventListener('focus', () => {
  isManualInputFocused = true;
});

el.manualBpm.addEventListener('blur', () => {
  isManualInputFocused = false;
});

setInterval(refreshState, 1000);
init();
