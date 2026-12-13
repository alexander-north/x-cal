export const ruleScript = `<script>
(() => {
  const get = id => document.getElementById(id);
  const cells = Array.from(get('matrix').querySelectorAll('select'));
  const preset=get('preset'), focus=get('focus-calendar');
  function refresh(){
    let changes=0;
    for(const cell of cells){
      const dirty=cell.value!==cell.dataset.current;
      if(dirty) changes++;
      cell.className=cell.value;
      cell.parentElement.classList.toggle('modified', dirty);
      cell.title=dirty ? 'Changed from ' + cell.dataset.current : 'Saved setting';
    }
    get('count').textContent=changes ? changes + (changes===1?' unsaved change':' unsaved changes') : 'No unsaved changes';
    get('review').disabled=get('reset-draft').disabled=!changes;
  }
  function selectPreset(){
    focus.hidden=!['collect','send','hub'].includes(preset.value);
  }
  selectPreset();
  preset.addEventListener('change',selectPreset);
  get('preset-bar').hidden=false;
  get('set-draft').addEventListener('click',()=>{
    for(const cell of cells){
      const inbound=cell.dataset.target===focus.value;
      switch(preset.value){
        case 'hub': cell.value=inbound?'details':'busy';break;
        case 'collect':cell.value=inbound?'details':'off';break;
        case 'send':cell.value=cell.dataset.source===focus.value?'busy':'off';break;
        case 'defaults':cell.value=cell.dataset.default;break;
        default:cell.value=preset.value;
      }
    }
    refresh();
  });
  get('matrix').addEventListener('change',refresh);
  get('reset-draft').hidden=false;
  get('reset-draft').addEventListener('click',()=>{
    for(const cell of cells)cell.value=cell.dataset.current;
    refresh();
  });
  const edit=get('edit-draft');
  if(edit){
    edit.hidden=false;
    edit.addEventListener('click',()=>{
      get('review-panel').remove();
      get('editor').hidden=false;
      window.scrollTo(0,0);
      (cells.find(c=>c.value!==c.dataset.current)||preset).focus({preventScroll:true});
    });
    get('apply-rules').addEventListener('submit',event=>{
      if(get('apply-rules').querySelector('input[type=checkbox]:checked') &&
         !confirm('Permanently delete the selected past busy blocks as well? Re-enabling sync will not restore them.'))event.preventDefault();
    });
  }
  window.addEventListener('pageshow',refresh);
  refresh();
})();
</script>`;

export const ruleStyles = `
.rule-page { --off-bg:var(--soft); overflow-wrap:anywhere }
.rule-page .back { color:var(--brand); font-weight:600; display:inline-block; margin-bottom:20px }
.rule-page .intro { color:var(--muted); margin:8px 0 20px; max-width:740px }
.rule-page .legend,.rule-page .legend span,.preset,.rule-actions,.default-line,.switch { display:flex; align-items:center; gap:10px; flex-wrap:wrap }
.rule-page .legend { gap:12px 24px; font-size:13px; margin-bottom:28px }
.rule-page .legend strong,.switch strong { padding:4px 10px; border-radius:7px; font-size:13px }
.rule-page select { color:var(--ink); background:var(--panel); padding:9px; border:1px solid var(--line); border-radius:8px; font:inherit; cursor:pointer; max-width:100% }
.rule-page option { color:var(--ink); background:var(--panel) }
.rule-page .details { color:var(--brand); background:var(--tint) }
.rule-page .busy { color:var(--good); background:var(--mint) }
.rule-page .off { color:var(--muted); background:var(--off-bg) }
.rule-page .preset { margin:0 0 12px; font-size:13px }
.preset label { font-weight:600; margin-right:2px }
.rule-page button:disabled { cursor:default; opacity:.58 }
.rule-page .matrix-scroll { overflow:auto; max-height:64vh; scroll-padding:90px 15px 10px 195px }
.matrix { table-layout:fixed; text-align:center; min-width:var(--width) }
.matrix th { white-space:normal; padding:13px; color:var(--ink); border-radius:0; line-height:1.4; font-size:13px }
.matrix thead th { position:sticky; top:0; z-index:2 }
.matrix th:first-child { text-align:left; width:190px; position:sticky; left:0; background:var(--soft); border-right:1px solid var(--line); z-index:1 }
.matrix thead th:first-child { color:var(--muted); z-index:3 }
.matrix tbody tr:last-child th {border-bottom:0}
.matrix td,.matrix td:last-child { padding:12px 11px; position:relative }
.matrix .self { color:var(--muted) }
.matrix .num { display:inline-grid; place-items:center; height:21px; min-width:21px; margin-right:6px; font-size:12px; border-radius:6px; color:var(--brand); background:var(--tint) }
.matrix .domain { color:var(--muted); font-weight:400 }
@media(min-width:881px) {
  .matrix .domain { display:block; font-size:12px }
  .matrix tbody .num { float:left; margin:7px 10px 0 0 }
  .matrix tbody th bdi {display:block; margin-left:31px}
  .matrix th { padding-block:10px }
}
.matrix thead .num { display:grid; width:21px; margin:0 auto 6px }
.matrix select { min-width:92px; width:100%; max-width:150px; border-color:transparent; font-weight:600; font-size:13px }
.matrix select:hover { border-color:currentColor }
.matrix td.modified select { box-shadow:0 0 0 2px var(--brand) }
.matrix .phone-from,.matrix .mobile-target { display:none }
.rule-actions { position:sticky; bottom:10px; z-index:4; margin:16px 0 24px; padding:12px 18px; box-shadow:0 4px 16px #10265412 }
.rule-actions span { margin-right:auto; font-weight:600; font-size:13px }
.rule-page .defaults { padding:18px 22px; font-size:13px }
.defaults summary { font-weight:600 }
.defaults summary:after { content:' +'; color:var(--brand) }
.defaults[open] summary:after { content:' −' }
.defaults p { color:var(--muted); margin:10px 0 }
.default-line { justify-content:space-between; padding:6px 0; border-top:1px solid var(--line) }
.rule-page .change { display:grid; gap:7px 16px; padding:20px 24px; grid-template-columns:1fr auto; align-items:center }
.change + .change { border-top:1px solid var(--line) }
.change .route { font-size:15px; font-weight:600 }
.change .impact { color:var(--muted); grid-column:1/-1; font-size:13px }
.impact p { margin-top:4px }
.remove-history { display:flex; align-items:flex-start; gap:6px; cursor:pointer; color:var(--danger); margin-top:12px; font-weight:600 }
@media(max-width:880px) {
 .rule-page .matrix-scroll { max-height:none; overflow:visible }
 .matrix { min-width:0 }
 .rule-page .matrix tbody tr { display:block; padding:0; border-bottom:0 }
 .matrix th:first-child { display:block; width:auto; padding:13px 16px; border:0; position:sticky; top:0; text-align:left; border-radius:0 }
 .matrix tr:first-child th { border-radius:16px 16px 0 0 }
 .matrix .phone-from,.matrix .mobile-target { display:inline }
 .matrix .num,.matrix .self { display:none }
 .matrix td,.matrix td:last-child { display:flex; justify-content:space-between; gap:8px; align-items:center; padding:10px 16px; font-size:13px }
 .matrix select { width:110px; flex-shrink:0; font-size:15px }
 .rule-page .change { display:flex; align-items:flex-start; flex-direction:column; padding:18px; gap:10px }
}
@media(max-width:600px){
 .rule-page .intro { font-size:13px }
 .rule-page .legend { gap:9px }
 .rule-page .preset select { width:100%; font-size:14px }
 .preset .btn { width:100% }
 .rule-actions { padding:12px; gap:8px }
 .rule-actions span { width:100%; text-align:center }
 .rule-actions .btn { flex:1; padding:9px 8px; font-size:13px }
 .rule-actions { bottom:6px }
 .rule-page .defaults { padding:14px }
}
`;
