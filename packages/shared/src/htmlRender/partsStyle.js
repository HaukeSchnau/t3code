/** An unknown part takes no room. Important, since a page's own rules reach the element itself. */
export const HIDDEN_CSS = ":host{display:none!important}";

// A page may place a part and give it room, but not restyle it: everything it could inherit starts
// over at `.t3`, and what it could set on the element is set here with more weight.
export const PART_CSS = `
:host{opacity:1!important;filter:none!important;transform:none!important;visibility:visible!important}
:host(t3-status),:host(t3-ask),:host(t3-decided){display:block}
:host(t3-change){display:inline-block;vertical-align:1px}
*{box-sizing:border-box}
.t3{all:initial;box-sizing:border-box;display:block;font:14.5px/1.45 var(--font-sans);color:var(--foreground);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;overflow-wrap:anywhere}
button,textarea{font:inherit;color:inherit;margin:0;-webkit-tap-highlight-color:transparent}
button{cursor:pointer}
button:disabled{opacity:.5;cursor:default}
:focus-visible{outline:2px solid var(--ring);outline-offset:-2px}
.dot{display:block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--muted-foreground)}
.dot.attention{background:var(--warning)}
.dot.good{background:var(--success)}
.dot.bad{background:var(--destructive)}
[role=alert]{margin:8px 0 0;font-size:13px;color:var(--destructive-foreground)}
.status{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--muted-foreground)}
.change a{display:inline-flex;align-items:center;gap:5px;padding:0 8px;border:1px solid var(--border);border-radius:99px;background:var(--card);color:inherit;font-size:12.5px;line-height:1.6;text-decoration:none;white-space:nowrap}
.change .dot{width:7px;height:7px}
.decided{display:flex;flex-wrap:wrap;align-items:flex-start;gap:0 10px;padding:8px 0;font-size:14px;line-height:1.4}
.decided.more{border-bottom:1px solid var(--border)}
.decided span{flex:1}
.decided button,.decided em{padding:0;border:0;background:none;color:var(--muted-foreground);font-size:13px;font-style:normal;white-space:nowrap}
.decided button{text-decoration:underline;text-underline-offset:3px}
.decided [role=alert]{flex-basis:100%;margin:2px 0 0}
.ask{padding:13px;border:1px solid var(--border);border-radius:16px;background:var(--card)}
h6,p{margin:0;font:inherit}
h6{font-weight:600}
.ask p:not([role=alert]){margin-top:3px;font-size:13.5px;line-height:1.4;color:var(--muted-foreground);white-space:pre-line}
.options{display:flex;flex-direction:column;margin-top:9px;border-radius:12px;overflow:hidden;background:var(--secondary)}
.option{display:flex;align-items:flex-start;gap:9px;width:100%;padding:10px 11px;border:0;border-bottom:1px solid var(--border);background:none;font-size:14px;line-height:1.35;text-align:start}
.option:last-child{border:0}
.option i{flex:none;display:grid;place-items:center;width:17px;height:17px;margin-top:1px;border:1.5px solid var(--muted-foreground);border-radius:99px}
.option[role=checkbox] i{border-radius:5px}
.option[aria-checked=true] i{border-color:var(--primary);background:var(--primary)}
.option[aria-checked=true] i::after{content:"";width:6px;height:6px;border-radius:inherit;background:var(--primary-foreground)}
.option small{display:block;color:var(--muted-foreground);font-size:12.5px}
.option b{margin-inline-start:5px;color:var(--success-foreground);font-size:12px;font-weight:600}
textarea{display:block;width:100%;margin-top:9px;padding:9px 11px;border:1px solid var(--border);border-radius:12px;background:var(--background);font-size:16px;line-height:1.35;resize:vertical}
textarea::placeholder{color:var(--muted-foreground)}
.send{margin-top:10px}
.send[hidden]{display:none}
.send button{width:100%;padding:9px 14px;border:0;border-radius:99px;background:var(--primary);color:var(--primary-foreground);font-size:14px}
`;
