/** Compact, one-scroll Firefox operator console. No page styles leak across the ShadowRoot. */
export const operatorConsoleStyles = `
:host{all:initial;font:14px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#162235;color-scheme:light;--surface:#fff;--canvas:#f7f8fa;--line:#dce2e8;--muted:#617083;--accent:#235caa;--accent-dark:#19477f}
*{box-sizing:border-box}button,input,select,textarea{font:inherit;color:inherit}
button{border:1px solid var(--line);border-radius:9px;background:var(--surface);min-height:36px;padding:7px 12px;cursor:pointer;transition:background .12s ease,border-color .12s ease}
button:hover:not(:disabled){background:#f0f4f8;border-color:#aebdcb}button:disabled{opacity:.55;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}button.primary:hover:not(:disabled){background:var(--accent-dark)}
button.danger{color:#a12d32;border-color:#dcacaf}button.ghost{background:transparent;border-color:transparent;color:var(--accent)}
button:focus-visible,input:focus-visible,select:focus-visible,textarea:focus-visible,a:focus-visible{outline:3px solid #7aa3df;outline-offset:2px}
.launcher{position:fixed;right:16px;bottom:16px;z-index:2147483646;border-radius:999px;background:#243a55;border-color:#243a55;color:#fff;padding:10px 15px;box-shadow:0 4px 14px #182b3c33}
dialog{position:fixed;inset:18px;margin:auto;border:1px solid var(--line);border-radius:15px;background:var(--surface);color:inherit;box-shadow:0 18px 75px #101c3050;padding:0;width:min(980px,calc(100vw - 24px));max-width:calc(100vw - 24px);height:min(760px,calc(100dvh - 24px));max-height:calc(100dvh - 24px);overflow:hidden}
dialog::backdrop{background:#16243888}dialog[open]{display:flex;flex-direction:column}
.header{display:flex;align-items:center;gap:12px;padding:14px 20px;border-bottom:1px solid var(--line);flex:none}
.brand{font-size:17px;font-weight:730;letter-spacing:-.025em}
.subtitle{color:var(--muted);font-size:12px;min-width:0;overflow-wrap:anywhere}
.spacer{flex:1}nav{display:flex;gap:4px;overflow-x:auto;padding:7px 16px;border-bottom:1px solid var(--line);flex:none}
nav button{border:0;background:none;white-space:nowrap;min-height:34px;padding:6px 13px;color:var(--muted);font-weight:500}
nav button[aria-selected=true]{color:var(--accent);background:#eaf2fc;font-weight:650}
.content{min-height:0;flex:1;overflow:auto;overscroll-behavior:contain;padding:20px 22px 28px;scrollbar-gutter:stable}
.footer{flex:none;border-top:1px solid var(--line);min-height:40px;padding:10px 20px;color:var(--muted);font-size:12px;display:flex;gap:10px;justify-content:space-between;align-items:center}
h2{font-size:20px;line-height:1.2;letter-spacing:-.02em;margin:0 0 5px}h3{font-size:15px;margin:0 0 6px;line-height:1.35}
p{margin:5px 0 11px}.muted{color:var(--muted)}.small{font-size:12px}.lead{font-size:13px;color:var(--muted);margin-bottom:18px}
.stack{display:grid;gap:13px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(255px,1fr));gap:12px}.card{min-width:0;border:1px solid var(--line);border-radius:12px;padding:15px 17px;background:var(--surface)}
.card.emphasis{background:#f5f9ff;border-color:#c6d9f2}.card.warning{background:#fffaf4;border-color:#eed6ba}
.card.error{background:#fff7f6;border-color:#edc5c3}.card.good{background:#f5fbf7;border-color:#cce4d3}
.card-title{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:7px;flex-wrap:wrap}
.pill{display:inline-block;font-size:11px;color:#3b5369;background:#ecf0f4;border-radius:999px;padding:4px 9px;white-space:nowrap}
.pill.success{background:#e5f4e9;color:#225c3c}.pill.error{background:#fdebe9;color:#a12d32}
.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px}
.field{display:grid;gap:5px;font-size:12px;font-weight:600;color:#3d5369;min-width:0;flex:1}
.field input,.field select,.field textarea{width:100%;background:var(--surface);border:1px solid #bfcbd7;border-radius:8px;min-height:36px;padding:8px 10px;color:#17283c;min-width:0;font-size:13px}
.field textarea{min-height:80px;resize:vertical}
.inline-form{display:flex;align-items:end;flex-wrap:wrap;gap:9px;margin:10px 0 2px}.inline-form .field{min-width:190px}
.item{border:1px solid var(--line);border-radius:11px;padding:14px 16px;margin-top:10px;min-width:0}
.item-name{font-weight:650;font-size:14px;overflow-wrap:anywhere}.meta{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.section-head{display:flex;align-items:center;gap:12px;justify-content:space-between;flex-wrap:wrap;margin:1px 0 15px}
details.advanced{margin-top:8px;border-top:1px solid var(--line);padding:10px 0 0}details.advanced summary{font-size:12px;color:var(--accent);cursor:pointer;font-weight:600}
details.advanced[open] summary{margin-bottom:12px}details.advanced .actions{padding-top:4px}
.confirm{border:1px solid #e0b6b6;background:#fff9f9;border-radius:10px;margin-top:12px;padding:13px}
.notice{overflow-wrap:anywhere;white-space:pre-wrap}.notice.error{color:#ab3133}.notice.success{color:#216c41}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--canvas);border:1px solid var(--line);border-radius:9px;padding:12px;font:12px/1.5 ui-monospace,Consolas,monospace}
code{font:12px ui-monospace,Consolas,monospace}
.empty{padding:20px 12px;border:1px dashed var(--line);border-radius:10px;color:var(--muted);text-align:center}
.kv{display:grid;grid-template-columns:minmax(110px,180px) 1fr;gap:5px 12px;font-size:12px}
.kv div:nth-child(odd){color:var(--muted)}.kv div:nth-child(even){overflow-wrap:anywhere}
.sr-only{position:absolute;width:1px;height:1px;margin:-1px;padding:0;clip:rect(0,0,0,0);overflow:hidden}
@media(max-width:700px){dialog{inset:6px;width:calc(100vw - 12px);max-width:calc(100vw - 12px);height:calc(100dvh - 12px);max-height:calc(100dvh - 12px)}
.header{padding:10px 13px}.content{padding:14px}.footer{padding:9px 12px}.grid{grid-template-columns:1fr}.inline-form{display:grid;grid-template-columns:1fr}.inline-form .field{min-width:0}
nav{padding:6px 9px}.card{padding:12px}.subtitle{display:none}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;
