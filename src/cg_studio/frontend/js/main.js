/**
 * main.js — app bootstrap, toolbar, keyboard shortcuts, file I/O, settings
 *
 * Phase 3: settings modal wired to GET/PUT /config.
 */
window.Toast = {
  show(msg, type='', dur=3000) {
    const el=document.createElement('div');
    el.className='toast'+(type?' '+type:''); el.textContent=msg;
    document.getElementById('toast-container').appendChild(el);
    setTimeout(()=>el.remove(), dur);
  }
};
window.Modal = {
  show(title, bodyHtml, okLabel='OK', cancelLabel='') {
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-body').innerHTML    = bodyHtml;
    document.getElementById('modal-ok').textContent   = okLabel;
    const cb = document.getElementById('modal-cancel');
    cb.textContent=cancelLabel; cb.style.display=cancelLabel?'':'none';
    document.getElementById('modal-overlay').classList.remove('hidden');
    return new Promise(res => {
      document.getElementById('modal-ok').onclick     = ()=>{ this.hide(); res(true); };
      document.getElementById('modal-cancel').onclick = ()=>{ this.hide(); res(false); };
    });
  },
  hide() { document.getElementById('modal-overlay').classList.add('hidden'); }
};

(async function main() {
  let blocks={}, _mandOut={}, _ramIn={}, _ramReserved={};
  try { blocks=await Api.getBlocks(); }
  catch(e) { Toast.show('Backend unreachable: '+e.message,'error',8000); }
  try { _mandOut=await Api.getMandatoryOutputs(); }
  catch(e) { console.warn('Could not fetch mandatory outputs:', e.message); }
  try { _ramIn=await Api.getRamsesInputs(); }
  catch(e) { console.warn('Could not fetch RAMSES inputs:', e.message); }
  try { _ramReserved=await Api.getRamsesReserved(); }
  catch(e) { console.warn('Could not fetch RAMSES reserved names:', e.message); }

  // ── Accent per model type ─────────────────────────────────────────────────
  // The colours live in css/style.css, one set per light and dark theme, keyed
  // on data-model: EXC blue, TOR green, INJ amber, TWOP purple. Any other
  // value matches no rule and keeps the EXC accent. The palette's RAMSES I/O
  // category follows the model type too, so every change of type goes here.
  function _showModelType(mt) {
    document.documentElement.dataset.model = mt;
    Palette.setModelType(mt);
  }

  // ── Light / dark theme ────────────────────────────────────────────────────
  // The preference is `system`, `light` or `dark`, saved as `theme` in
  // config.json; the server writes it into the page as data-theme-pref.
  // data-theme on <html> always holds the theme in effect.
  const _systemLight = matchMedia('(prefers-color-scheme: light)');
  let _themePref = 'system';
  function _applyColourTheme(pref) {
    _themePref = ['light','dark'].includes(pref) ? pref : 'system';
    document.documentElement.dataset.theme = _themePref === 'system'
      ? (_systemLight.matches ? 'light' : 'dark')
      : _themePref;
  }
  _systemLight.addEventListener('change', ()=>{
    if (_themePref === 'system') _applyColourTheme('system'); });
  _applyColourTheme(document.documentElement.dataset.themePref);

  Palette.init(blocks, {
    modelType:     Store.get().model_type || 'exc',
    ramsesInputs:  _ramIn,
    ramsesOutputs: _mandOut,
  });
  Forms.init(onChange);
  Canvas.init(blocks, onSelect, onChange);
  DslPreview.init();
  Resizers.init();
  _syncHeader();
  DslPreview.schedule();
  _seedRamsesIO(Store.get().model_type || 'exc');
  _reload();

  // ── Model type + name ────────────────────────────────────────────────────
  document.getElementById('sel-model-type').addEventListener('change', e=>{
    Store.patch({model_type:e.target.value});
    _showModelType(e.target.value);
    onChange();
  });
  document.getElementById('inp-model-name').addEventListener('change', e=>{
    const n=e.target.value.trim().replace(/\s+/g,'_')||'my_model';
    e.target.value=n; Store.patch({model_name:n});
    document.getElementById('model-title').textContent=n; onChange(); });

  // ── Undo / Redo / Delete / Fit ────────────────────────────────────────────
  document.getElementById('btn-undo').addEventListener('click',()=>{
    if(Store.undo()){_reload();Forms.refresh();_syncHeader();onChange();} });
  document.getElementById('btn-redo').addEventListener('click',()=>{
    if(Store.redo()){_reload();Forms.refresh();_syncHeader();onChange();} });
  document.getElementById('btn-del').addEventListener('click',()=>Canvas.deleteSelected());
  document.getElementById('btn-fit').addEventListener('click',()=>Canvas.fitView());
  document.getElementById('btn-check').addEventListener('click',()=>{
    const issues = CheckModel.run(Store.get(), {
      ramsesInputs:   _ramIn,
      ramsesOutputs:  _mandOut,
      ramsesReserved: _ramReserved,
    });
    CheckModel.render(issues);
  });
  // Toggle the Issues panel when the user clicks its header.
  document.getElementById('issues-header').addEventListener('click',()=>{
    document.getElementById('issues-wrap').classList.toggle('collapsed');
  });

  // ── New ──────────────────────────────────────────────────────────────────
  document.getElementById('btn-new').addEventListener('click', async ()=>{
    const types = [
      ['exc',  'Excitation controller (exc)'],
      ['tor',  'Torque controller (tor)'],
      ['inj',  'Injector (inj)'],
      ['twop', 'Two-port (twop)'],
    ];
    const current = Store.get().model_type || 'exc';
    const opts = types.map(([v,l]) =>
      `<option value="${v}"${v===current?' selected':''}>${l}</option>`).join('');
    const body =
      `<p>Discard the current model and create a new one?</p>
       <label for="new-model-type" style="display:block;margin-top:10px">Model type:</label>
       <select id="new-model-type" style="margin-top:4px;width:100%">${opts}</select>`;
    const ok = await Modal.show('New Model', body, 'Create', 'Cancel');
    if (!ok) return;
    const chosen = (document.getElementById('new-model-type')||{}).value || 'exc';
    Store.reset();
    Store.patch({model_type: chosen}, false);
    _seedRamsesIO(chosen);
    _reload(); Forms.refresh(); _syncHeader(); onChange();
  });

  // ── Load DSL ─────────────────────────────────────────────────────────────
  document.getElementById('btn-load-dsl').addEventListener('click',()=>
    document.getElementById('file-input-dsl').click());
  document.getElementById('file-input-dsl').addEventListener('change', async e=>{
    const f=e.target.files[0]; if(!f) return; e.target.value='';
    try {
      const parsed=await Api.parseDSL(await f.text());
      const proj=ProjectAdapter.parsedToFrontend(parsed, blocks, {
        ramsesInputs:   _ramIn,
        ramsesOutputs:  _mandOut,
        ramsesReserved: _ramReserved,
      });
      if(parsed.errors&&parsed.errors.length)
        Toast.show('Parse warnings: '+parsed.errors.join('; '),'',6000);
      Store.set(proj); _reload(); Forms.refresh(); _syncHeader(); onChange();
      Toast.show('Loaded: '+proj.model_name,'success');
      _warnFloatingStates();
    } catch(err){ Toast.show('Parse error: '+err.message,'error'); } });

  // ── Load Project ──────────────────────────────────────────────────────────
  document.getElementById('btn-load-project').addEventListener('click',()=>
    document.getElementById('file-input-project').click());
  document.getElementById('file-input-project').addEventListener('change', async e=>{
    const f=e.target.files[0]; if(!f) return; e.target.value='';
    try {
      const proj=JSON.parse(await f.text());
      Store.set(proj); _reload(); Forms.refresh(); _syncHeader(); onChange();
      Toast.show('Project loaded: '+proj.model_name,'success');
      _warnFloatingStates();
    } catch(err){ Toast.show('Load error: '+err.message,'error'); } });

  // ── Save Project ──────────────────────────────────────────────────────────
  document.getElementById('btn-save').addEventListener('click',()=>{
    const p=Store.get();
    _dl(new Blob([JSON.stringify(p,null,2)],{type:'application/json'}),(p.model_name||'model')+'.json');
    Toast.show('Project saved','success'); });

  // ── Export DSL ────────────────────────────────────────────────────────────
  document.getElementById('btn-export-dsl').addEventListener('click', async ()=>{
    if(!(await _validateMandatoryOutputs())) return;
    if(!(await _validateFloatingStates())) return;
    await DslPreview.renderNow();
    const dsl=DslPreview.getLast();
    if(!dsl){Toast.show('Nothing to export','error');return;}
    _dl(new Blob([dsl],{type:'text/plain'}),(Store.get().model_name||'model')+'.txt');
    Toast.show('DSL exported','success'); });

  // ── Run Codegen ───────────────────────────────────────────────────────────
  document.getElementById('btn-codegen').addEventListener('click', async ()=>{
    if(!(await _validateMandatoryOutputs())) return;
    await DslPreview.renderNow();
    const dsl=DslPreview.getLast();
    if(!dsl){Toast.show('Generate DSL first','error');return;}
    const p=Store.get(); Toast.show('Running codegen\u2026');
    try {
      const res=await Api.runCodegen(dsl,p.model_type,p.model_name);
      if(!res.success){
        // The backend answers 200 even when CODEGEN fails, so the verdict is
        // `success`, not the HTTP status. Show what CODEGEN printed: a crash
        // reports on stderr, a DSL error on stdout.
        const log=[res.stderr,res.stdout].filter(s=>s&&s.trim()).join('\n');
        const why=res.returncode!==0
          ? 'CODEGEN exited with code '+res.returncode+' and wrote no .f90.'
          : 'CODEGEN wrote no .f90.';
        await Modal.show('Codegen Error',
          '<p>'+_esc(why)+'</p><pre>'+_esc(log.slice(-8000)||'(no output)')+'</pre>','Close');
      } else {
        const f90=res.f90_text;
        const confirmed=await Modal.show(
          'Success \u2014 '+p.model_name+'.f90',
          '<pre>'+_esc(f90.slice(0,8000))+(f90.length>8000?'\n\u2026':'')+'</pre>',
          'Download .f90','Close');
        if(confirmed&&f90) _dl(new Blob([f90],{type:'text/plain'}),(p.model_name||'model')+'.f90');
      }
    } catch(err){ Toast.show('Codegen failed: '+err.message,'error'); } });

  // ── Settings modal ────────────────────────────────────────────────────────
  document.getElementById('btn-settings').addEventListener('click', async ()=>{
    // Load current config from backend
    let cfg = {};
    try { cfg = await Api.getConfig(); }
    catch(e) { Toast.show('Cannot load config: '+e.message,'error'); return; }

    const overlay = document.getElementById('settings-overlay');
    // Read-only, and fetched separately: this is a property of the installed
    // package rather than a stored setting.
    const verEl = document.getElementById('cfg-codegen-version');
    verEl.textContent = '\u2026';
    Api.getCodegenVersion()
      .then(v=>{ verEl.textContent = v.bundled
        ? v.version
        : v.version+' (no build for '+v.platform+')'; })
      .catch(()=>{ verEl.textContent = 'unknown'; });
    document.getElementById('cfg-theme').value        = cfg.theme        || 'system';
    document.getElementById('cfg-host').value         = cfg.host         || '127.0.0.1';
    document.getElementById('cfg-port').value         = cfg.port         || 8765;
    document.getElementById('settings-status').textContent = '';
    overlay.classList.remove('hidden');
  });

  document.getElementById('settings-cancel').addEventListener('click',()=>{
    document.getElementById('settings-overlay').classList.add('hidden'); });

  document.getElementById('settings-save').addEventListener('click', async ()=>{
    const statusEl = document.getElementById('settings-status');
    statusEl.textContent = 'Saving\u2026';
    statusEl.className = '';
    const payload = {
      theme:        document.getElementById('cfg-theme').value,
      host:         document.getElementById('cfg-host').value.trim(),
      port:         parseInt(document.getElementById('cfg-port').value, 10) || 8765
    };
    try {
      await Api.updateConfig(payload);
      _applyColourTheme(payload.theme);
      statusEl.textContent = '\u2713 Saved. Restart server for host/port changes to take effect.';
      statusEl.className = 'settings-ok';
      Toast.show('Settings saved','success');
      setTimeout(()=>document.getElementById('settings-overlay').classList.add('hidden'), 1200);
    } catch(e) {
      statusEl.textContent = 'Error: '+e.message;
      statusEl.className = 'settings-err';
    }
  });

  // Close settings overlay on backdrop click
  document.getElementById('settings-overlay').addEventListener('click', e=>{
    if(e.target===document.getElementById('settings-overlay'))
      document.getElementById('settings-overlay').classList.add('hidden');
  });

  // ── Keyboard shortcuts ────────────────────────────────────────────────────
  document.addEventListener('keydown', e=>{
    const tag=document.activeElement.tagName;
    if(tag==='INPUT'||tag==='TEXTAREA') return;
    if(e.key==='Delete'||e.key==='Backspace') Canvas.deleteSelected();
    if((e.ctrlKey||e.metaKey)&&e.key==='z'){e.preventDefault();
      if(Store.undo()){_reload();Forms.refresh();_syncHeader();onChange();}}
    if((e.ctrlKey||e.metaKey)&&(e.key==='y'||(e.shiftKey&&e.key==='Z'))){
      e.preventDefault(); if(Store.redo()){_reload();Forms.refresh();_syncHeader();onChange();}}
    if((e.ctrlKey||e.metaKey)&&e.key==='s'){e.preventDefault();
      document.getElementById('btn-save').click();}
    if(e.key==='Escape') {
      document.getElementById('settings-overlay').classList.add('hidden');
      Modal.hide();
    }
  });

  // ── Validation ────────────────────────────────────────────────────────────
  async function _validateMandatoryOutputs() {
    const p=Store.get();
    const required=_mandOut[p.model_type]||[];
    if(!required.length) return true;
    const produced=new Set();
    p.models.forEach(m=>(m.outputs||[]).forEach(o=>produced.add(o)));
    const missing=required.filter(r=>!produced.has(r));
    if(!missing.length) return true;
    const html='<p>Missing mandatory outputs for <b>'+_esc(p.model_type)+'</b>:</p>'
      +'<ul>'+missing.map(s=>'<li><code>'+_esc(s)+'</code></li>').join('')+'</ul>'
      +'<p style="color:var(--warning)">The codegen binary will reject this model.</p>';
    return Modal.show('Missing Mandatory Outputs', html, 'Export Anyway', 'Cancel');
  }

  // Floating-state check: a state literal sitting on a port of block A while
  // the same state appears somewhere else in the project (as an output,
  // wire signal, or another literal) means a wire is missing between them.
  function _findFloatingStateIssues() {
    const p = Store.get(), mt = p.model_type || 'exc';
    return Validate.findFloatingStateIssues(p,
      [...(_ramIn[mt] || []), ...(_ramReserved[mt] || [])]);
  }
  function _warnFloatingStates() {
    const issues = _findFloatingStateIssues();
    if (!issues.length) return;
    const groups = Validate.summariseIssues(issues);
    const list = groups.slice(0, 4)
      .map(g => g.state + ' (' + g.models.length + ' blocks)').join(', ');
    const more = groups.length > 4 ? ' \u2026' : '';
    Toast.show(
      'Floating state reference'+(groups.length>1?'s':'')+': '+list+more+
        '. Inspect those blocks to wire them up.',
      'warning', 8000);
  }
  async function _validateFloatingStates() {
    const issues = _findFloatingStateIssues();
    if (!issues.length) return true;
    const groups = Validate.summariseIssues(issues);
    const rows = groups.map(g =>
      '<li><code>'+_esc(g.state)+'</code> referenced by '+g.models.length+
      ' blocks without a shared wire</li>').join('');
    const html =
      '<p>The following states are referenced by multiple blocks but the '+
      'connections are not wired on the canvas:</p>'+
      '<ul>'+rows+'</ul>'+
      '<p style="color:var(--warning)">The emitted DSL may not compile. '+
      'Wire the connectors up before exporting, or click <b>Export Anyway</b>.</p>';
    return Modal.show('Floating State Connectors', html, 'Export Anyway', 'Cancel');
  }

  // ── Internal helpers ──────────────────────────────────────────────────────
  // Seed the canvas with one ramses_in per RAMSES input and one ramses_out
  // per mandatory output for the given model type. Inputs go in a left
  // column, outputs in a right column. Call BEFORE _reload() so loadProject
  // picks them up.
  function _seedRamsesIO(mt) {
    const ins  = _ramIn[mt]   || [];
    const outs = _mandOut[mt] || [];
    const inBlock  = blocks['ramses_in'];
    const outBlock = blocks['ramses_out'];
    if (!inBlock || !outBlock) return;
    const LEFT_X = 40, RIGHT_X = 900, STEP_Y = 90, Y0 = 60;
    ins.forEach((name, i) => {
      Store.addModel({
        id: Store.nextId(), df_id: null, block_type: 'ramses_in',
        label: inBlock.label, color: inBlock.color,
        args: {name}, outputs: ['['+name+']'], inputs: [],
        pos: {x: LEFT_X, y: Y0 + i*STEP_Y}
      }, false);
    });
    outs.forEach((name, i) => {
      Store.addModel({
        id: Store.nextId(), df_id: null, block_type: 'ramses_out',
        label: outBlock.label, color: outBlock.color,
        args: {name}, outputs: [], inputs: [null],
        pos: {x: RIGHT_X, y: Y0 + i*STEP_Y}
      }, false);
    });
  }

  function onSelect(sid) { Forms.showInspector(sid); _status(); }
  function onChange()    { DslPreview.schedule(); _undoRedo(); _status(); }
  function _reload()     { Canvas.loadProject(Store.get()); }
  function _syncHeader() {
    const p=Store.get();
    document.getElementById('sel-model-type').value=p.model_type||'exc';
    document.getElementById('inp-model-name').value=p.model_name||'my_model';
    document.getElementById('model-title').textContent=p.model_name||'Untitled model';
    _showModelType(p.model_type||'exc');
  }
  function _undoRedo() {
    document.getElementById('btn-undo').disabled=!Store.canUndo();
    document.getElementById('btn-redo').disabled=!Store.canRedo();
  }
  function _status() {
    const p=Store.get(), sorted=Store.topoSort();
    document.getElementById('canvas-status').innerHTML = !sorted
      ? '<span style="color:var(--danger)">&#9888; Cycle detected</span>'
      : p.models.length+' blocks, '+p.wires.length+' wires';
  }
  function _dl(blob,name){
    const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download=name;
    a.click(); URL.revokeObjectURL(a.href);
  }
  function _esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }

  _undoRedo(); _status();
})();
