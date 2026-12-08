// Copy buttons for code blocks and anchor links for headings. The pages work without it.
for (const pre of document.querySelectorAll('pre')) {
  let box = pre.parentElement;
  if (!box.classList.contains('code')) {
    box = document.createElement('div');
    box.className = 'code';
    pre.replaceWith(box);
    box.append(pre);
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'copy';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(pre.innerText.replace(/\n$/, ''));
      button.textContent = 'Copied';
      button.dataset.done = '';
    } catch {
      button.textContent = 'Copy failed';
    }
    setTimeout(() => {
      button.textContent = 'Copy';
      delete button.dataset.done;
    }, 1600);
  });
  box.append(button);
}

for (const h of document.querySelectorAll('.content h2[id], .content h3[id]')) {
  const a = document.createElement('a');
  a.className = 'anchor';
  a.href = `#${h.id}`;
  a.setAttribute('aria-label', `Link to ${h.textContent}`);
  a.textContent = '#';
  h.append(a);
}
