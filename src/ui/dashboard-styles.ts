export const dashboardStyles = `
* { box-sizing:border-box }
:root {
  color-scheme:light;
  --bg:#f5f7fb; --panel:#fff; --soft:#f8f9fc; --ink:#172641; --muted:#586a83;
  --line:#e1e7f0; --brand:#2456d9; --tint:#edf3ff; --good:#08765c; --mint:#e3f7ef;
  --warn:#98500a; --amber:#fff1d9; --danger:#b3263e; --shadow:0 2px 4px #18356605;
}
html[data-theme=dark] {
  color-scheme:dark;
  --bg:#0d1422; --panel:#151f30; --soft:#192538; --ink:#edf3ff; --muted:#acbbd2;
  --line:#2c3b51; --brand:#94b4ff; --tint:#203457; --good:#66e2b8; --mint:#153932;
  --warn:#ffcc84; --amber:#3f301e; --danger:#ff94a5; --shadow:none;
}
body { margin:0; font:14px/1.48 "Segoe UI",system-ui,sans-serif; background:var(--bg); color:var(--ink);
  font-variant-numeric:tabular-nums; -webkit-font-smoothing:antialiased }
h1,h2,h3,p,form { margin:0 }
button,input,a,summary { font:inherit; color:inherit }
button,summary { padding:0; background:none; border:none; cursor:pointer }
button:disabled { opacity:.65; cursor:wait }
a { text-decoration:none }
svg { flex:none; display:block }
button,a,summary,label { -webkit-tap-highlight-color:transparent }
:focus-visible,.theme label:focus-within { outline:3px solid var(--brand); outline-offset:3px }
[hidden] { display:none!important }
.wrap { width:min(1192px,92%); margin:auto }
.top { background:var(--panel); border-bottom:1px solid var(--line) }
.top .wrap,.identity,.tools,.brand,.title,.row,.btn,.actions,.summary,.metric,.sync-state,.privacy,.calendar-name,.theme,.closer {
  display:flex; align-items:center; gap:10px
}
.top .wrap { min-height:78px; justify-content:space-between; padding:14px 0 }
.brand { font-size:27px; font-weight:730; letter-spacing:-1.6px; gap:9px }
.brand svg { width:36px; height:36px }
.tools { gap:24px; min-width:0 }
.theme { border:1px solid var(--line); background:var(--soft); border-radius:10px; padding:3px; gap:1px }
.theme label { position:relative; padding:7px; border-radius:7px; cursor:pointer; color:var(--muted) }
.theme input { position:absolute; width:1px; height:1px; opacity:0 }
.theme label:has(:checked) { background:var(--panel); color:var(--brand); box-shadow:0 1px 4px #23396026 }
.identity { min-width:0; border-left:1px solid var(--line); padding-left:23px; gap:13px }
.identity div { min-width:0; text-align:right; overflow-wrap:anywhere }
.identity strong { font-size:13px }
.identity small { display:block; font-size:12px; color:var(--muted) }
.identity form { display:flex; gap:5px; flex:none }
.btn,summary.more { display:inline-flex; justify-content:center; background:var(--panel);
  border:1px solid var(--line); padding:8px 13px; gap:7px; border-radius:9px; font-weight:600;
  white-space:nowrap; box-shadow:var(--shadow); font-size:13px; min-height:36px }
.btn:hover,summary.more:hover,details[open] summary.more { background:var(--tint); border-color:var(--brand); color:var(--brand) }
.btn-primary { color:#fff; background:#2858dc; border-color:#2858dc; padding:10px 17px; font-size:14px }
.btn-primary:hover { background:#1945bc; color:#fff }
.btn-danger,.danger,.error { color:var(--danger) }
.icon-only { width:38px; padding:0 }
main { padding:36px 0 60px }
.title { justify-content:space-between; margin-bottom:22px }
.accounts-footer { display:flex; gap:10px; flex-wrap:wrap }
h1 { font-size:clamp(26px,3.5vw,34px); line-height:1.2; letter-spacing:-1.3px; font-weight:660 }
h2 { font-size:19px; font-weight:650; letter-spacing:-.45px }
h3 { font-size:18px }
.subtle,.time,small { color:var(--muted) }
small { font-size:12px }
.notice { color:var(--brand); font-weight:600; margin-top:6px }
.panel { background:var(--panel); border:1px solid var(--line); border-radius:16px; box-shadow:var(--shadow) }
.summary { padding:24px 26px; gap:0 }
.sync-state { flex:1.8; gap:15px; padding-right:12px }
.sync-state .badge { padding:13px; border-radius:50%; color:var(--good); background:var(--mint) }
.sync-state.warn .badge { color:var(--warn); background:var(--amber) }
.sync-state strong { display:block; font-size:18px; letter-spacing:-.45px; font-weight:640 }
.sync-state p { font-size:13px; margin-top:3px; color:var(--muted) }
.metric { flex:.9; flex-direction:column; align-items:flex-start; gap:0; padding-left:4%; border-left:1px solid var(--line) }
.metric strong { font-size:26px; font-weight:630; line-height:1.2; letter-spacing:-.65px }
.metric span { font-size:13px; color:var(--muted); margin-top:3px }
.section-heading { margin:32px 0 13px; display:flex; align-items:center; justify-content:space-between; gap:10px }
.section-heading .row { gap:8px }
.section-heading .row svg { color:var(--muted) }
table { border-collapse:separate; border-spacing:0; width:100%; text-align:left; font-size:14px }
th,td { padding:17px 14px; border-bottom:1px solid var(--line); vertical-align:middle }
th { padding-block:13px; color:var(--muted); background:var(--soft); font-size:12px; font-weight:600; white-space:nowrap }
th:first-child,td:first-child { padding-left:23px }
th:last-child,td:last-child { padding-right:23px }
th:first-child { border-top-left-radius:16px }
th:last-child { border-top-right-radius:16px }
tbody tr:last-child td { border-bottom:none }
.calendars td:nth-child(2),.calendars td:nth-child(3),.calendars th:nth-child(2),.calendars th:nth-child(3) { text-align:right }
.calendars td:nth-child(4),.calendars th:nth-child(4) { padding-left:3.6% }
.calendar-name { gap:12px; font-weight:600; overflow-wrap:anywhere }
.calendar-icon { display:grid; place-items:center; width:36px; height:36px; flex:none; border-radius:10px;
  color:var(--brand); background:var(--tint) }
tr:nth-child(4n+2) .calendar-icon { color:var(--good); background:var(--mint) }
tr:nth-child(4n+3) .calendar-icon { color:#8350ca; background:#f2eaff }
tr:nth-child(4n) .calendar-icon { color:var(--warn); background:var(--amber) }
.privacy-control { position:relative; display:inline-flex; align-items:center; font-size:13px }
.privacy { gap:6px; padding:6px 0 }
.privacy-on,.privacy-off { display:inline-block; text-align:center; min-width:40px; padding:2px 6px; font-weight:700 }
.privacy-on { background:var(--mint); color:var(--good); border-radius:20px }
.privacy-off { color:var(--danger) }
.privacy-help { display:grid; place-items:center; width:30px; height:32px; color:var(--muted) }
.privacy-help:hover { color:var(--brand) }
.privacy-control [role=tooltip] { display:none; position:absolute; bottom:100%; right:-70px;
  width:min(290px,80vw); z-index:6; padding:12px 15px; border-radius:10px;
  background:var(--ink); color:var(--panel); box-shadow:0 6px 22px #0a214328 }
.privacy-control:not(.dismissed):focus-within [role=tooltip] { display:block }
.privacy-control.below [role=tooltip] { top:100%; bottom:auto }
@media(hover:hover) {
  .privacy-control:not(.dismissed):hover [role=tooltip] { display:block }
}
.track { width:33px; height:19px; background:#8493a9; border-radius:12px; padding:3px }
.track:after { content:""; display:block; border-radius:50%; width:13px; height:13px; background:white }
[aria-pressed=true] .track { background:#0b9372 }
[aria-pressed=true] .track:after { transform:translateX(14px) }
.status { font-weight:600; font-size:13px; display:inline; white-space:nowrap; color:var(--good) }
.status:before { content:""; display:inline-block; margin-right:6px; width:7px; height:7px; border-radius:50%; background:currentColor }
.warning { color:var(--warn) }
.time { font-size:12px; display:block; white-space:nowrap }
.actions { gap:7px; justify-content:flex-end }
.actions .sync { color:var(--brand) }
details { position:relative }
summary.more { list-style:none; padding:7px 10px; align-items:center }
summary::-webkit-details-marker { display:none }
.menu { position:absolute; right:0; z-index:5; width:222px; background:var(--panel); border:1px solid var(--line);
  border-radius:12px; padding:6px; box-shadow:0 10px 30px #0a214324; margin-top:6px }
.menu.above { bottom:calc(100% + 6px) }
.menu button,.menu a { display:flex; align-items:center; gap:9px; text-align:left; padding:11px; border-radius:7px;
  width:100%; font-size:13px; font-weight:550 }
.menu button:hover,.menu a:hover { background:var(--soft) }
.menu hr { border:none; border-top:1px solid var(--line); margin:5px 0 }
.empty { padding:34px; text-align:center; color:var(--muted) }
.activity td { padding-block:12px; font-size:13px; overflow-wrap:anywhere }
.activity th,.activity td { text-align:right }
.activity th:nth-child(-n+2),.activity td:nth-child(-n+2),.activity th:last-child,.activity td:last-child { text-align:left }
.activity .error { max-width:250px }
.activity time { white-space:nowrap }
dialog { color:var(--ink); margin:auto }
dialog::backdrop { background:#04132e75 }
.modal-backdrop { padding:0; border:0; background:none; width:min(94%,440px); overflow:visible }
.verification { margin-top:12px; padding:16px 24px; display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between }
.verification p,.direction,.progress { display:block; font-size:13px; margin-top:3px }
.verification p { color:var(--muted) }
.progress { color:var(--warn); max-width:190px; font-size:12px }
.choices { display:grid; gap:10px; margin-block:18px }
.choices .btn { white-space:normal }
@media(max-width:1000px){.verification { padding:16px }.section-heading { flex-wrap:wrap }}
.modal { background:var(--panel); border:1px solid var(--line); width:min(100%,440px); max-height:90vh; overflow:auto;
  overflow-wrap:anywhere; padding:26px; border-radius:17px; box-shadow:0 16px 52px #00102b33 }
.modal p { margin-top:10px; color:var(--muted) }
#identities { color:var(--ink); width:min(94%,490px) }
#identities::backdrop { background:#04132e75 }
#identities .row { justify-content:space-between }
#identities label { display:block; font-size:13px; font-weight:600; margin-top:15px }
#identities input,#identities select,#identities textarea { display:block; width:100%; border:1px solid var(--line);
  border-radius:8px; padding:9px; background:var(--soft); color:inherit; font:400 14px/1.4 "Segoe UI",system-ui,sans-serif; margin-top:5px }
#identities textarea { margin-top:12px; font-size:13px }
#identities a { color:var(--brand); text-decoration:underline }
#identities .modal-actions { align-items:center; font-size:13px }
.modal-actions { margin-top:22px; display:flex; justify-content:flex-end; gap:10px; flex-wrap:wrap }
.modal-error h3 { color:var(--danger) }
.modal-open { overflow:hidden }
.spinner { height:14px; width:14px; display:inline-block; border:2px solid currentColor; border-right-color:transparent;
  border-radius:100%; animation:spin .7s linear infinite }
@keyframes spin { to { transform:rotate(1turn) } }
@media(max-width:1030px) {
  .wrap { width:95% }
  th,td { padding-inline:9px }
  .calendars td:nth-child(4),.calendars th:nth-child(4) { padding-left:14px }
  .summary { padding:20px }
  .metric { padding-left:3% }
  .calendar-icon { display:none }
}
@media(max-width:880px) {
  .wrap { width:92% }
  main { padding-top:25px }
  .top .wrap,.tools,.summary { flex-wrap:wrap }
  .top .wrap { display:grid; grid-template-columns:1fr auto; gap:12px }
  .tools { display:contents }
  .identity { grid-column:1/-1; padding:12px 0 0; border-left:0; border-top:1px solid var(--line); justify-content:space-between }
  .identity div { text-align:left }
  .identity .btn { padding:7px 9px }
  .summary { gap:15px 0 }
  .sync-state { flex:auto; width:100%; border-bottom:1px solid var(--line); padding-bottom:16px }
  .metric:first-of-type,.sync-state + .metric { padding-left:0; border:0 }
  .metric span { font-size:12px }
  .metric strong { font-size:22px }
  .calendar-icon { display:grid }
  table,tbody { display:block }
  thead { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
  tbody tr { display:grid; gap:13px 10px; padding:18px; grid-template-columns:1fr 1fr 1fr 1fr; align-items:center }
  tbody tr+tr { border-top:1px solid var(--line) }
  tbody td,tbody td:first-child,tbody td:last-child,.calendars td:nth-child(4) { padding:0; border:0; min-width:0 }
  .calendars td:first-child { grid-column:1/-1 }
  .calendars td:nth-child(2),.calendars td:nth-child(3) { text-align:left }
  .calendars td:nth-child(4),.calendars td:nth-child(5),.calendars td:nth-child(6) { grid-column:span 2 }
  .calendars td:nth-child(4) { justify-self:end }
  .calendars td:only-child { grid-column:1/-1 }
  .calendars td:nth-child(2):before,.calendars td:nth-child(3):before,.calendars td:nth-child(4):before,
  .activity td:not(:nth-child(-n+2)):before { display:block; font-size:11px; color:var(--muted); margin-bottom:2px }
  .calendars td:nth-child(2):before { content:"Events" }
  .calendars td:nth-child(3):before { content:"Busy blocks" }
  .calendars td:nth-child(4):before { content:"Incoming privacy" }
  .privacy { padding:2px 0 }
  .privacy-control [role=tooltip] { right:0 }
  .activity td,.activity td:nth-child(-n+2) { text-align:left }
  .activity td:nth-child(-n+2),.activity td:last-child { grid-column:1/-1 }
  .activity td:nth-child(2) { grid-row:1; font-weight:600 }
  .activity td[data-label]:before { content:attr(data-label) }
  .activity .error { max-width:none }
  .activity td:last-child:not(.error) { display:none }
  .title { flex-wrap:wrap; gap:14px }
  .btn-primary { padding:9px 12px; font-size:13px }
}
@media(max-width:520px) {
  .accounts-footer { gap:7px; width:100% }
  .accounts-footer .btn { flex:1; padding-inline:8px }
  .actions { flex-wrap:wrap }
  .calendars td:nth-child(5),.calendars td:nth-child(6) { grid-column:1/-1 }
  .actions .sync,.actions .more { width:100% }
  .actions > * { flex:1 }
  #identities { padding:18px }
  #identities select,#identities input { font-size:16px }
  .identity { flex-wrap:wrap }
  .identity form { gap:8px }
  .sync-state strong { font-size:16px }
  .summary { padding:16px }
  .sync-state .badge { padding:9px }
  .metric { padding-left:4% }
  h2 { font-size:17px }
}
`;
