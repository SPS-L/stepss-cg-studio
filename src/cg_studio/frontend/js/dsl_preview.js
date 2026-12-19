/**
 * dsl_preview.js — debounced live DSL preview with syntax highlighting
 */
window.DslPreview = (() => {
  let _timer=null, _last='';
  const EL = () => document.getElementById('dsl-preview-content');

  // A comment runs from `!` to the end of its line and is coloured as one
  // span; the rules for sections, numbers and references apply only to the
  // code before it.
  function _hlCode(code) {
    return code
      .replace(/^(\s*%\w+)/,'<span class="dsl-section">$1</span>')
      .replace(/\b(-?\d+\.?\d*([eE][+-]?\d+)?)\b/g,'<span class="dsl-number">$1</span>')
      .replace(/\{([^}]+)\}/g,'<span class="dsl-string">{$1}</span>')
      .replace(/\[([^\]]+)\]/g,'<span class="dsl-keyword">[$1]</span>');
  }

  function _hl(txt) {
    return txt
      .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      .split('\n')
      .map(line => {
        const i = line.indexOf('!');
        if (i < 0) return _hlCode(line);
        return _hlCode(line.slice(0, i)) +
               '<span class="dsl-comment">' + line.slice(i) + '</span>';
      })
      .join('\n');
  }

  async function _render() {
    try {
      const dsl = await Api.emitDSL(Store.get());
      _last = dsl; EL().innerHTML = _hl(dsl);
    } catch(e) {
      EL().innerHTML = '<span class="dsl-comment">! ' + String(e.message||'emit error').replace(/</g,'&lt;') + '</span>';
    }
  }

  return {
    init() {
      document.getElementById('btn-copy-dsl').addEventListener('click', () => {
        if (!_last) return;
        navigator.clipboard.writeText(_last).then(()=>Toast.show('DSL copied','success'));
      });
    },
    schedule()       { clearTimeout(_timer); _timer=setTimeout(_render,600); },
    async renderNow(){ clearTimeout(_timer); await _render(); },
    getLast()        { return _last; }
  };
})();
