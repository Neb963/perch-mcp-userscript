/** Single-scroll task-first operator surface. Appearance never implies authority. */
export const operatorConsoleStyles = `
:host{all:initial;color-scheme:light;font:14px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--canvas:#f5f7f9;--surface:#fff;--ink:#172736;--muted:#607181;--line:#d9e1e7;--accent:#275e99;--accent-hover:#194977;--risk:#a33536;color:var(--ink)}
*{box-sizing:border-box}button,input,select,textarea{font:inherit}
button{min-height:36px;padding:7px 12px;border-radius:8px;background:var(--surface);border:1px solid #c3ced8;color:var(--ink);cursor:pointer;transition:none}
button:hover:not(:disabled){background:#eaf1f8;border-color:#9bb3c6}
button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);font-weight:650;color:#fff}
button.primary:hover:not(:disabled){background:var(--accent-hover)}
button.danger{border-color:#d9acaf;color:var(--risk)}
button.subtle{border-color:transparent;color:var(--accent);padding-inline:7px;background:transparent}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,summary:focus-visible{outline:3px solid #80aee0;outline-offset:2px}
.launcher{position:fixed;right:14px;bottom:14px;z-index:2147483646;padding:8px 14px;border-radius:30px;color:#fff;background:#223b52;border:1px solid #223b52;box-shadow:0 4px 14px #0002}
.launcher:hover:not(:disabled){background:#314c64}
dialog{position:fixed;inset:12px;margin:auto;padding:0;border:1px solid var(--line);border-radius:14px;background:var(--surface);color:var(--ink);box-shadow:0 20px 65px #122a3d50;width:min(880px,calc(100vw - 24px));max-width:calc(100vw - 24px);height:min(850px,calc(100dvh - 24px));max-height:calc(100dvh - 24px);overflow:hidden}
dialog::backdrop{background:#172b3e82}
dialog[open]{display:flex;flex-direction:column}
.header{flex:none;display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--line)}
.brand{font-size:17px;letter-spacing:-.03em}.subtitle{font-size:12px;color:var(--muted);max-width:45ch;overflow-wrap:anywhere}
.spacer{flex:1}.header button{min-height:32px}
nav{display:flex;flex-wrap:wrap;gap:3px;align-items:center;padding:7px 16px;overflow-x:hidden;border-bottom:1px solid var(--line);flex:none;scrollbar-width:thin}
nav button{white-space:nowrap;border:0;min-height:34px;padding:6px 12px;background:transparent;color:var(--muted)}
nav button[aria-selected=true]{background:#e7eff8;color:var(--accent);font-weight:650}
.workspace-create>summary{color:var(--accent);cursor:pointer;font-size:13px;font-weight:650;width:fit-content}
.workspace-create[open]>summary{margin-bottom:10px}
.compact-label strong{line-height:1.2}
.compact-table .compact-label .pill{display:table;line-height:1.15}
.content{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;padding:20px 22px 28px;scrollbar-gutter:stable}
.footer{flex:none;display:flex;gap:14px;align-items:center;justify-content:space-between;border-top:1px solid var(--line);padding:7px 19px;min-height:46px;color:var(--muted);font-size:12px}
.footer button{min-height:31px}
h2{font-size:21px;line-height:1.25;letter-spacing:-.03em;margin:0 0 5px}
h3{font-size:15px;line-height:1.35;letter-spacing:-.01em;margin:0 0 9px}
p{margin:5px 0 11px;overflow-wrap:anywhere}.lead{font-size:13px;color:var(--muted);margin-bottom:16px}
.small{font-size:12px}.muted,.meta,.hint{color:var(--muted)}.hint{font-size:13px;line-height:1.45}
.setup-stack{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:stretch}
.card{border:1px solid var(--line);background:var(--surface);border-radius:11px;padding:16px 17px;min-width:0;margin:0 0 12px}
.setup-card{margin:0;min-height:152px;display:flex;flex-direction:column;gap:4px}
.setup-card .actions{margin-top:auto;padding-top:9px}
.card.emphasis{border-color:#b4cde6;background:#f6faff}
.card.good{border-color:#b9dbca;background:#f8fcfa}
.card.error{border-color:#e0b5b7;background:#fff8f8}
.card.warning{border-color:#ead1a6;background:#fffaf2}
.muted-card{margin-top:14px;background:var(--canvas)}
.stack{display:grid;gap:12px}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.section-head{display:flex;justify-content:space-between;align-items:start;gap:10px;margin-bottom:14px}
.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:9px}
.field{display:grid;gap:5px;flex:1;min-width:150px;font-size:12px;color:var(--muted);font-weight:600}
.field input,.field select,.field textarea{width:100%;min-height:36px;padding:7px 10px;color:var(--ink);background:var(--surface);border:1px solid #b5c4cf;border-radius:8px;min-width:0}
.field textarea{resize:vertical;min-height:75px}
.inline-form{display:flex;gap:9px;align-items:end;flex-wrap:wrap;margin:9px 0 4px}
.inline-form .field{min-width:180px}
.item{border:1px solid var(--line);border-radius:9px;padding:13px 15px;margin:9px 0;min-width:0}
.item-name{font-size:14px;font-weight:650;overflow-wrap:anywhere}
.meta{font-size:12px;overflow-wrap:anywhere}
.pill{font-size:11px;border-radius:6px;background:#e7edf2;color:#496173;padding:4px 8px;display:inline-block}
.pill.success{color:#226243;background:#e2f1e8}
.pill.error{color:#9f3036;background:#fae8e8}
.connected-line{color:#216445;font-weight:650}
.endpoint{display:block;font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--ink);background:var(--canvas);border:1px solid var(--line);border-radius:7px;padding:9px;overflow-wrap:anywhere;user-select:all}
details.advanced{border-top:1px solid var(--line);padding:9px 0 0;margin-top:10px}
details.advanced summary{color:var(--accent);font-size:12px;font-weight:650;cursor:pointer}
details.advanced[open] summary{margin-bottom:12px}
.confirm{border:1px solid #dbb1b4;border-radius:9px;padding:13px 15px;background:#fff8f8;margin:0 0 13px}
.confirm-risk{display:flex;gap:8px;align-items:start;margin:12px 0;font-size:12px;color:var(--ink);font-weight:500}
.confirm-risk input{margin-top:2px;flex:none}
.notice{min-width:0;overflow-wrap:anywhere}.notice.error{color:var(--risk)}.notice.success{color:#2e6847}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--canvas);border:1px solid var(--line);border-radius:8px;padding:11px;font:12px/1.5 ui-monospace,Consolas,monospace}
.empty{padding:17px;border:1px dashed var(--line);border-radius:9px;text-align:center;color:var(--muted)}
.kv{display:grid;grid-template-columns:minmax(110px,180px) 1fr;gap:4px 12px;font-size:12px}.kv div:nth-child(odd){color:var(--muted)}.kv div:nth-child(even){overflow-wrap:anywhere}
.sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;clip:rect(0,0,0,0);overflow:hidden}
.table-controls{display:flex;align-items:end;gap:10px;margin:10px 0;flex-wrap:wrap}.table-controls .field:first-child{flex:2;min-width:130px}.table-controls .field:nth-child(2){flex:0 1 100px;min-width:75px}.table-controls [role=status]{padding:6px 0;min-width:110px}
.compact-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:13px}.compact-table th,.compact-table td{padding:5px 8px;text-align:left;border-bottom:1px solid var(--line);min-width:0;vertical-align:middle}.compact-table th:first-child{width:25%}.compact-table th:nth-child(2){width:35%}.compact-table th:last-child{width:40%}.compact-table th button{min-height:25px;padding:3px 0}.compact-table .compact-label strong{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.compact-meta{font-size:12px;line-height:1.35;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.compact-table .compact-label .pill{padding:2px 5px;margin-top:2px}.compact-actions .row-actions{display:inline-flex;max-width:75%;vertical-align:middle}.compact-actions button{font-size:12px;min-height:28px;padding:4px 7px;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.compact-detail{background:var(--canvas)}.compact-expanded[hidden]{display:none}.table-paging{display:flex;gap:8px;justify-content:flex-end;margin:8px 0}.table-paging button{font-size:12px;min-height:30px}.compact-table .compact-detail{padding:12px}
@media(max-width:700px){.compact-table th:first-child{width:30%}.compact-table th:nth-child(2){width:30%}.compact-table th:last-child{width:40%}.compact-table th,.compact-table td{padding:3px 4px}.compact-actions .row-actions{display:block;max-width:100%}.compact-meta{white-space:normal;overflow-wrap:anywhere}}
@media(max-width:700px){dialog{inset:6px;width:calc(100vw - 12px);max-width:calc(100vw - 12px);height:calc(100dvh - 12px);max-height:calc(100dvh - 12px)}.header{padding:11px 13px}.content{padding:14px}.footer{padding:7px 11px}.setup-stack,.grid{grid-template-columns:1fr}.setup-card{min-height:0}.inline-form{display:grid;grid-template-columns:1fr}.inline-form .field{min-width:0}nav{padding:5px 8px}.card{padding:13px}.subtitle{display:none}}
@media(prefers-color-scheme:dark){:host{color-scheme:dark;--canvas:#15202a;--surface:#1d2b37;--ink:#ecf2f7;--muted:#b1c0cb;--line:#3a4c5a;--accent:#80b6ed;--accent-hover:#427cae;--risk:#f2a4a7}button{border-color:#516575}button:hover:not(:disabled){background:#304557}button.primary{color:#fff;background:#346d9f;border-color:#346d9f}button.primary:hover:not(:disabled){background:#407eb3}button.subtle{background:transparent}nav button[aria-selected=true]{background:#29445d}.field input,.field select,.field textarea{border-color:#536d7c}.card.emphasis,.card.good,.card.error,.card.warning,.muted-card,.confirm{background:#23323f;border-color:#536575}.pill{background:#304353;color:#d4e2eb}.pill.success{background:#254e3d;color:#c8f2d7}.endpoint{color:var(--ink)}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;
