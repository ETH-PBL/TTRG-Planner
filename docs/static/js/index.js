document.addEventListener('DOMContentLoaded', () => {
  // Tabs: <div class="tabs" data-tab-group="x"> controls <div class="tab-panels" data-tab-group="x">
  document.querySelectorAll('.tabs[data-tab-group]').forEach((tabs) => {
    const group = tabs.dataset.tabGroup;
    const panels = document.querySelector(`.tab-panels[data-tab-group="${group}"]`);
    tabs.querySelectorAll('li[data-tab]').forEach((tab) => {
      tab.addEventListener('click', () => {
        tabs.querySelectorAll('li').forEach((t) => t.classList.toggle('is-active', t === tab));
        panels.querySelectorAll('.tab-panel').forEach((p) => {
          p.classList.toggle('is-active', p.dataset.tab === tab.dataset.tab);
        });
      });
    });
  });

  // Before/after comparison sliders
  document.querySelectorAll('.compare-slider').forEach((slider) => {
    const range = slider.querySelector('.compare-range');
    const update = () => slider.style.setProperty('--pos', `${range.value}%`);
    range.addEventListener('input', update);
    update();
  });

  // Copy BibTeX
  const copyBtn = document.querySelector('.copy-bibtex');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const text = document.getElementById('bibtex').innerText;
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.querySelector('span:last-child').textContent = 'Copied!';
      } catch (e) {
        copyBtn.querySelector('span:last-child').textContent = 'Press Ctrl+C';
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('bibtex'));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      setTimeout(() => {
        copyBtn.querySelector('span:last-child').textContent = 'Copy';
      }, 2000);
    });
  }
});
