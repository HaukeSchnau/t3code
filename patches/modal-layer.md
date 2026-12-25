# Modal layer

## Purpose

A question the client raises must sit on top of whatever is already open, so the person sees it and
answers it. Upstream gives each centered overlay its own fixed z-index: ordinary dialogs and alerts
at 50, the media viewer at 60, toasts at 70, the command palette at 80. The palette therefore covers
an alert opened while it is up. A confirmation asked over the open palette, such as "Add the backend
at …?" (a `requestConfirmDialog`, rendered by `ConfirmDialogHost` as an `AlertDialog`), lands behind
it and cannot be read or answered.

## Behavior

- `apps/web/src/index.css` defines one `--z-modal: 80` layer. Only the two surfaces that must
  out-stack each other share it: the command palette (`command.tsx`) and confirm/alert dialogs
  (`alert-dialog.tsx`, both backdrop and viewport). Because they share a z-index, they stack by
  DOM/open order, and a confirmation raised over the palette is the newest, so it is on top and
  takes input.
- Everything else keeps its upstream layer: ordinary dialogs at z-50 (`dialog.tsx`,
  `dialog-styles.ts`), the media viewer at z-60, toasts at z-70, menus and popovers at z-130. In
  particular toasts stay above ordinary dialogs, so an error raised from a dialog is still readable,
  and raising only the alert layer leaves Settings, the file preview and sign-in modals where they
  were.
- Scope: an _ordinary_ dialog (not a confirm/alert) opened while the palette is up still renders
  below it. In practice opening such a dialog closes the palette first; only the asynchronous
  confirmation stays over an open palette, and that is an `AlertDialog`.

## Coverage

`apps/web/src/components/ui/modalLayer.browser.test.tsx` loads the compiled stylesheet, opens the
command palette, raises a confirmation over it, asserts the alert viewport's computed z-index is 80
(so the test is not vacuous), checks the confirmation is the element hit at its own centre, and that
clicking it resolves. A second case checks Enter cancels rather than confirming unseen.
