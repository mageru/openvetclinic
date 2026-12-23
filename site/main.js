const copyButton = document.querySelector('[data-copy-command]');
const command = document.querySelector('#demo-command');
const status = document.querySelector('.copy-status');
const text = command?.textContent.trim();

if (copyButton && text && status && navigator.clipboard?.writeText) {
  copyButton.hidden = false;
  copyButton.addEventListener('click', async () => {
    status.textContent = '';
    try {
      await navigator.clipboard.writeText(text);
      status.textContent = 'Command copied.';
    } catch {
      status.textContent = 'Couldn’t copy automatically. Select and copy the command above.';
    }
  });
}
