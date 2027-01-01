# Size containers in hidden panes

## Context

Electron 44.13.2 and later crash the window when Chromium postpones a size container's style update
to a layout that never reaches it ([electron/electron#56405](https://github.com/electron/electron/issues/56405)).
Upstream opts out three components in `content-visibility: auto` rows with its `container-unskipped`
utility. The redesign also keeps the chats of background tabs mounted under
`content-visibility: hidden` (`SurfaceHost.tsx`), and those hold many more containers, such as the
timeline and the composer. Switching threads while an agent worked in a background tab crashed the
desktop app within a few clicks.

## Required behavior

Every size container opts out, in the document (`index.css`) and in each shadow root (`diffTheme.css`,
`pierre-tree-theme.css`), including those a library declares. Write new ones as Tailwind classes, so
the rule in `index.css` finds them. After a `@pierre/*` upgrade, search its styles for `container`.

## Removal

Drop these rules once the desktop app runs an Electron that fixes the issue. Check it with agents
streaming into background tabs, with and without a screen reader: 46.0.0-beta.8 fixed only the case
without one.
