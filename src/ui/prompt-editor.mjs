import { createApp } from '#reader-host';
import { defaultPrompt, isSummaryPrompt, maxPromptLength } from '../summary-prompt.mjs';

// Keep the settings dialog at the size chosen by the host when it opens.
const app = createApp({ autoResize: false });
document.documentElement.classList.toggle('embedded', window.parent !== window);

const form = document.querySelector('form');
const prompt = document.querySelector('#prompt');
const status = document.querySelector('#status');
const restore = document.querySelector('#restore');
const save = document.querySelector('#save');
const retry = document.querySelector('#retry');
prompt.maxLength = maxPromptLength;

let saved;
let busy = false;

function render() {
  prompt.disabled = busy || saved === undefined;
  save.disabled = prompt.disabled || prompt.value.trim() === saved;
  restore.disabled = prompt.disabled || prompt.value === defaultPrompt;
  retry.hidden = busy || saved !== undefined;
}

async function call(name, args = {}) {
  const { structuredContent, isError, content } = await app.callServerTool({ name, arguments: args });
  if (isError || typeof structuredContent?.prompt !== 'string') {
    throw new Error(content?.find(({ type }) => type === 'text')?.text ?? 'Something went wrong. Try again.');
  }
  return structuredContent;
}

async function loadPrompt() {
  busy = true;
  status.textContent = 'Loading prompt…';
  render();
  try {
    ({ prompt: saved } = await call('get_hn_summary_prompt'));
    prompt.value = saved;
    status.textContent = '';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    render();
  }
}

retry.addEventListener('click', loadPrompt);
prompt.addEventListener('input', () => {
  status.textContent = '';
  render();
});
restore.addEventListener('click', () => {
  prompt.value = defaultPrompt;
  status.textContent = saved === defaultPrompt ? '' : 'Save to apply the default prompt.';
  render();
  prompt.focus();
});
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (save.disabled) return;
  const value = prompt.value.trim();
  if (!isSummaryPrompt(value)) {
    status.textContent = 'Include both {article_url} and {discussion_url}.';
    prompt.focus();
    return;
  }
  busy = true;
  status.textContent = 'Saving…';
  render();
  try {
    const result = await call('save_hn_summary_prompt', { prompt: value });
    saved = result.prompt;
    prompt.value = saved;
    status.textContent = result.syncPending ? 'Saved on this device. Cloud sync is pending.' : 'Prompt saved.';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
    render();
  }
});

function setTheme({ theme } = {}) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
}

app.onhostcontextchanged = setTheme;
app.connect().then(() => {
  setTheme(app.getHostContext());
  return loadPrompt();
}).catch(() => {
  status.textContent = 'Could not connect. Reopen the editor from the plugin’s Settings.';
});
