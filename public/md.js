// Tiny, safe Markdown renderer (headings, lists, quotes, bold/italic, code, links, images). All text is escaped first.
(function () {
  const e = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inl = s => e(s)
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, a, u) => /^(\/media\/\d+|https:\/\/[^\s]+)$/.test(u) ? `<img src="${u}" alt="${a}" loading="lazy">` : m)
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, u) => /^https?:\/\/[^\s]+$/.test(u) ? `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>` : t)
    .replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  window.mdHtml = src => {
    let h = '', list = null, para = [];
    const flush = () => { if (para.length) { h += `<p>${inl(para.join(' '))}</p>`; para = []; } }, close = () => { if (list) { h += `</${list}>`; list = null; } };
    for (const raw of String(src || '').split('\n')) {
      const l = raw.trimEnd(); let m;
      if (!l.trim()) { flush(); close(); }
      else if ((m = l.match(/^(#{1,3})\s+(.*)/))) { flush(); close(); h += `<h${m[1].length + 1}>${inl(m[2])}</h${m[1].length + 1}>`; }
      else if ((m = l.match(/^\s*[-*]\s+(.*)/))) { flush(); if (list !== 'ul') { close(); h += '<ul>'; list = 'ul'; } h += `<li>${inl(m[1])}</li>`; }
      else if ((m = l.match(/^\s*\d+\.\s+(.*)/))) { flush(); if (list !== 'ol') { close(); h += '<ol>'; list = 'ol'; } h += `<li>${inl(m[1])}</li>`; }
      else if ((m = l.match(/^>\s?(.*)/))) { flush(); close(); h += `<blockquote>${inl(m[1])}</blockquote>`; }
      else if (/^---+$/.test(l)) { flush(); close(); h += '<hr>'; }
      else { close(); para.push(l); }
    }
    flush(); close(); return h;
  };
})();
