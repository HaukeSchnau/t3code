export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "t3/notifications/shortcuts";
export const KEY_DOWN_METHOD = "t3/notifications/keydown";
export const OPEN_IMAGE_METHOD = "t3/notifications/open-image";

export const THEME_FRAGMENT_KEY = "t3-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "t3-contain-scroll";

export const FILE_PREVIEW_SCROLL_METHOD = "t3/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "t3/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "t3/notifications/file-preview-scroll-restored";

// Fork (patches/html-render-bridge.md): the page bridge.
/** Where a focused field sits, so a host that the keyboard covers can scroll it into view. */
export const FOCUS_METHOD = "t3/notifications/focus";
export const STATE_FRAGMENT_KEY = "t3-state";

export const HTML_RENDER_SEND_METHOD = "t3/send";
export const HTML_RENDER_CALL_TOOL_METHOD = "t3/call-tool";
export const HTML_RENDER_COPY_METHOD = "t3/copy";
/** The request's id names the subscription in the data notices and in the unsubscribe notice. */
export const HTML_RENDER_SUBSCRIBE_METHOD = "t3/subscribe";
export const HTML_RENDER_UNSUBSCRIBE_METHOD = "t3/notifications/unsubscribe";
/** `{ id, value }` for each read, `{ id, error }` for a failed one; the subscription stays. */
export const HTML_RENDER_SUBSCRIPTION_METHOD = "t3/notifications/subscription";
/** The page's document is going, so whatever posts next from its frame is another document. */
export const HTML_RENDER_UNLOAD_METHOD = "t3/notifications/unload";
/** The bridge posts this on each trusted click; a send or tool call spends one. */
export const HTML_RENDER_ACTIVATED_METHOD = "t3/notifications/activated";
export const HTML_RENDER_STORAGE_METHOD = "t3/notifications/storage";
export const HTML_RENDER_STORAGE_MAX_BYTES = 64 * 1024;

// Fork (patches/front-page.md): T3's live parts. Each message to the app carries the document's key,
// which page script can't read.
/** Which parts the page has. The first one also tells the app the key. */
export const HTML_RENDER_PARTS_METHOD = "t3/notifications/parts";
/** The user tapped a choice, something the agent drew for one, or typed. Nothing is sent. */
export const HTML_RENDER_PARTS_PICK_METHOD = "t3/notifications/parts-pick";
/** Sends the choice the app holds for an ask. Costs one click. */
export const HTML_RENDER_PARTS_ANSWER_METHOD = "t3/parts/answer";
/** Tells the agent that the user objects to a decision. Costs one click. */
export const HTML_RENDER_PARTS_OBJECT_METHOD = "t3/parts/object";
/** What every part shows, from the app. */
export const HTML_RENDER_PARTS_STATE_METHOD = "t3/notifications/parts-state";
