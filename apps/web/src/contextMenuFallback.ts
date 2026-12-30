import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import { type M, mSource, msg } from "gt-react";

import { watchBack } from "./components/ui/open-popups";
import { trackSafePolygon, type SafePolygonSide } from "./lib/safePolygon";
import { windowControlsOverlayHeight } from "./lib/windowControlsOverlay";
import { lastInputThreadPopout, onInputWindowChange } from "./threadPopoutStore";

import { MENU_ITEM_ROW_CLASS, MENU_SUB_TRIGGER_ROW_CLASS } from "./components/ui/menu";
import { prepareFocusReturn } from "./components/ui/focus-return";
import { createContextMenuIconSvg, hasContextMenuIcon } from "./contextMenuIcons";

function createLeadingSpacer(): HTMLSpanElement {
  const spacer = document.createElement("span");
  spacer.className = "-mx-0.5 size-[15px] shrink-0";
  spacer.style.cssText =
    "display:inline-block;width:15px;height:15px;margin-inline:-0.125rem;flex-shrink:0;";
  spacer.setAttribute("aria-hidden", "true");
  return spacer;
}

function clampMenuPosition(
  menu: HTMLDivElement,
  preferredLeft: number,
  preferredTop: number,
  view: Window,
) {
  const rect = menu.getBoundingClientRect();
  const left = Math.min(Math.max(4, preferredLeft), Math.max(4, view.innerWidth - rect.width - 4));
  // Windows and Linux draw the window buttons over the page, whatever the menu's z-index.
  const minTop = windowControlsOverlayHeight(view) + 4;
  const top = Math.min(
    Math.max(minTop, preferredTop),
    Math.max(minTop, view.innerHeight - rect.height - 4),
  );
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

function isNodeWithinMenuStack(target: EventTarget | null, menuStack: readonly HTMLDivElement[]) {
  // Not `instanceof Node`: a thread pop-out's own nodes belong to its window.
  if (typeof Node !== "undefined" && target !== null && "nodeType" in target) {
    return menuStack.some((menu) => menu.contains(target as Node));
  }
  if (!target || typeof target !== "object") {
    return false;
  }

  let current: unknown = target;
  while (current && typeof current === "object") {
    if (menuStack.includes(current as HTMLDivElement)) {
      return true;
    }
    current = (current as { parent?: unknown }).parent;
  }
  return false;
}

function resolveSubmenuSide(trigger: HTMLElement, submenu: HTMLElement): SafePolygonSide {
  const triggerRect = trigger.getBoundingClientRect();
  const submenuRect = submenu.getBoundingClientRect();
  return submenuRect.left + submenuRect.width / 2 < triggerRect.left + triggerRect.width / 2
    ? "left"
    : "right";
}

interface SubmenuSafePolygon {
  readonly trigger: HTMLButtonElement;
  pendingAction: (() => void) | null;
  stop: () => void;
}

let activeContextMenuDismiss: ((restoreFocus?: boolean) => void) | null = null;

export function isContextMenuOpen(): boolean {
  return activeContextMenuDismiss !== null;
}

export function dismissContextMenu(restoreFocus = true): void {
  activeContextMenuDismiss?.(restoreFocus);
  activeContextMenuDismiss = null;
}

export function showContextMenuFallback<T extends string>(
  items: readonly ContextMenuItem<T>[],
  position?: { x: number; y: number },
  source?: ContextMenuSource,
  m: M = mSource,
  minWidth?: number,
): Promise<T | null> {
  dismissContextMenu();
  return new Promise<T | null>((resolve) => {
    // A thread pop-out's chat runs in this page, so the globals name the main window.
    const popout = lastInputThreadPopout();
    const view = popout?.window ?? window;
    const ownerDocument = popout?.window.document ?? document;
    let focusedElement = ownerDocument.activeElement;
    while (focusedElement?.shadowRoot?.activeElement) {
      focusedElement = focusedElement.shadowRoot.activeElement;
    }
    // Not `instanceof HTMLElement`: markup parsed in a pop-out belongs to its window.
    const previouslyFocusedElement =
      focusedElement !== null && "focus" in focusedElement ? (focusedElement as HTMLElement) : null;
    // The button that opened this menu reports it open and names it, like the app's other menus.
    const menuButton =
      previouslyFocusedElement?.getAttribute("aria-haspopup") === "menu"
        ? previouslyFocusedElement
        : null;
    const menuStack: HTMLDivElement[] = [];
    const submenuTriggerStack: Array<HTMLButtonElement | undefined> = [];
    const backWatchStack: Array<() => void> = [];
    const safePolygonByLevel: Array<SubmenuSafePolygon | undefined> = [];
    let isDisposed = false;
    let keyboardInteraction = !position;
    let canDismissFromPointer = false;

    const stopSafePolygonFromLevel = (minLevel: number) => {
      for (let index = minLevel; index < safePolygonByLevel.length; index += 1) {
        const guard = safePolygonByLevel[index];
        if (!guard) continue;
        safePolygonByLevel[index] = undefined;
        guard.stop();
      }
      safePolygonByLevel.length = Math.min(safePolygonByLevel.length, minLevel);
    };

    const dismiss = (restoreFocus = true) => cleanup(null, restoreFocus);

    const cleanup = (result: T | null, restoreFocus = true) => {
      if (isDisposed) {
        return;
      }
      isDisposed = true;
      for (const stopWatchingBack of backWatchStack) stopWatchingBack();
      stopSafePolygonFromLevel(0);
      if (activeContextMenuDismiss === dismiss) {
        activeContextMenuDismiss = null;
      }
      ownerDocument.removeEventListener("keydown", onKeyDown, true);
      ownerDocument.removeEventListener("pointerdown", onPointerDown, true);
      ownerDocument.removeEventListener("contextmenu", onContextMenu, true);
      ownerDocument.removeEventListener("focusin", onFocusIn);
      view.removeEventListener("blur", onWindowBlur);
      stopWatchingInputWindow();
      menuButton?.setAttribute("aria-expanded", "false");
      const shouldRestoreFocus =
        restoreFocus && isNodeWithinMenuStack(ownerDocument.activeElement, menuStack);
      for (const menu of menuStack) {
        menu.remove();
      }
      if (shouldRestoreFocus && previouslyFocusedElement?.isConnected) {
        prepareFocusReturn(document);
        const focusOptions = { preventScroll: true, focusVisible: keyboardInteraction };
        previouslyFocusedElement.focus(focusOptions);
      }
      resolve(result);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      const level = menuStack.findIndex((menu) =>
        isNodeWithinMenuStack(ownerDocument.activeElement, [menu]),
      );
      if (level < 0) return;
      keyboardInteraction = true;
      const menu = menuStack[level]!;
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button")].filter(
        (button) => !button.disabled,
      );
      const index = buttons.indexOf(ownerDocument.activeElement as HTMLButtonElement);
      let target: HTMLButtonElement | undefined;
      switch (event.key) {
        case "ArrowDown":
          target = buttons[(index + 1) % buttons.length];
          break;
        case "ArrowUp":
          target =
            buttons[(index < 0 ? buttons.length - 1 : index - 1 + buttons.length) % buttons.length];
          break;
        case "Home":
          target = buttons[0];
          break;
        case "End":
          target = buttons.at(-1);
          break;
        case "ArrowRight":
          if (buttons[index]?.getAttribute("aria-haspopup") !== "menu") return;
          buttons[index]?.click();
          break;
        case " ":
        case "Enter":
          // Keyboard activation must not depend on the opening pointer gesture's frame.
          canDismissFromPointer = true;
          buttons[index]?.click();
          break;
        case "ArrowLeft":
          if (level === 0) return;
        // Fall through to cancel this submenu only.
        case "Escape":
          closeMenu(level);
          break;
        case "Tab":
          // Tab closes the menu and continues from the element that opened it.
          cleanup(null);
          return;
        default:
          return;
      }
      stopSafePolygonFromLevel(0);
      event.preventDefault();
      event.stopPropagation();
      if (target && target !== submenuTriggerStack[level + 1]) closeMenusFromLevel(level + 1);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
    };

    const onFocusIn = (event: FocusEvent) => {
      if (!isNodeWithinMenuStack(event.target, menuStack)) cleanup(null, false);
    };
    const onWindowBlur = () => cleanup(null, false);

    const onPointerDown = (event: PointerEvent) => {
      keyboardInteraction = false;
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) {
        return;
      }
      cleanup(null);
    };

    const onContextMenu = (event: MouseEvent) => {
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) {
        return;
      }
      event.preventDefault();
      cleanup(null);
    };

    const closeMenusFromLevel = (level: number) => {
      stopSafePolygonFromLevel(Math.max(0, level - 1));
      if (
        level > 0 &&
        menuStack.length > level &&
        isNodeWithinMenuStack(ownerDocument.activeElement, menuStack.slice(level))
      ) {
        menuStack[level - 1]?.focus({ preventScroll: true });
      }
      while (menuStack.length > level) {
        submenuTriggerStack.pop()?.setAttribute("aria-expanded", "false");
        backWatchStack.pop()?.();
        menuStack.pop()?.remove();
      }
    };

    const closeMenu = (level: number) => {
      const parent = submenuTriggerStack[level];
      if (parent) {
        parent.focus({ preventScroll: true });
        closeMenusFromLevel(level);
      } else cleanup(null);
    };

    const openMenu = (
      entries: readonly ContextMenuItem<T>[],
      preferredLeft: number,
      preferredTop: number,
      level: number,
      parentTrigger?: HTMLButtonElement,
    ) => {
      closeMenusFromLevel(level);

      const menu = document.createElement("div");
      menu.className =
        "surface-popover fixed z-[10000] min-w-40 max-w-sm overflow-hidden rounded-card text-popover-foreground outline-none [-webkit-app-region:no-drag]";
      menu.style.cssText =
        "position:fixed;z-index:10000;min-width:10rem;max-width:min(24rem, calc(100vw - 0.5rem));overflow:hidden;border-radius:var(--radius-card);color:var(--contrast-popover-foreground);outline:none;pointer-events:auto;";
      // Web context menus keep their design widths even when labels are short.
      // Use action ids so native menu contracts and localized labels stay unchanged.
      const ids = new Set<string>(entries.map((item) => item.id));
      const designWidth =
        ids.has("rename") && ids.has("mark-unread")
          ? 256
          : ids.has("snooze:custom")
            ? 220
            : ids.has("open-in-preview")
              ? 232
              : 180;
      const menuWidth = Math.max(designWidth, level === 0 ? (minWidth ?? 0) : 0);
      menu.style.minWidth = `min(${menuWidth}px, calc(100vw - 0.5rem))`;
      menu.style.left = `${preferredLeft}px`;
      menu.style.top = `${preferredTop}px`;
      menu.dataset.level = String(level);
      menu.dataset.contextMenu = "true";
      // Theme CSS styles menus through this documented hook, like the component menus.
      menu.dataset.slot = "menu-popup";
      menu.setAttribute("role", "menu");
      menu.setAttribute(
        "aria-label",
        parentTrigger?.textContent ??
          menuButton?.getAttribute("aria-label") ??
          m(msg("Context menu")),
      );
      menu.tabIndex = -1;

      // Size to the content and scroll only past the viewport; clampMenuPosition
      // keeps the same viewport clearance on each edge.
      const inner = document.createElement("div");
      inner.className = "min-w-0 max-w-sm overflow-y-auto overflow-x-hidden p-1";
      inner.style.cssText =
        "max-height:calc(100vh - 0.5rem - var(--native-titlebar-height, 0px));min-width:0;max-width:24rem;overflow-x:hidden;overflow-y:auto;padding:0.25rem;--popup-item-radius:calc(var(--radius-card) - 5px);display:flex;flex-direction:column;";

      const hasLeadingVisual = entries.some(
        (entry) =>
          entry.header !== true &&
          (typeof entry.checked === "boolean" ||
            typeof entry.iconImage === "string" ||
            (typeof entry.icon === "string" && hasContextMenuIcon(entry.icon))),
      );

      for (const item of entries) {
        if (item.separatorBefore === true && inner.children.length > 0) {
          const separator = document.createElement("div");
          separator.className = "mx-2 my-1 h-px shrink-0 bg-hairline";
          separator.style.cssText =
            "height:1px;flex-shrink:0;margin:0.25rem 0.5rem;background:var(--hairline);";
          separator.dataset.contextMenuSeparator = "true";
          separator.setAttribute("role", "separator");
          inner.appendChild(separator);
        }

        if (item.header === true) {
          const header = document.createElement("div");
          header.className = "px-2 py-1.5 text-meta text-dim-foreground";
          header.textContent = item.label;
          inner.appendChild(header);
          continue;
        }

        const hasChildren = Array.isArray(item.children) && item.children.length > 0;
        const isLeafDestructive =
          !hasChildren && (item.destructive === true || item.id === ("delete" as T));

        const button = document.createElement("button");
        button.type = "button";
        const isDisabled = item.disabled === true;
        button.disabled = isDisabled;
        button.tabIndex = -1;
        button.setAttribute("role", "menuitem");
        button.setAttribute("aria-disabled", String(isDisabled));
        const rowBase = `${hasChildren ? MENU_SUB_TRIGGER_ROW_CLASS : MENU_ITEM_ROW_CLASS} [&>svg:not(:last-child)]:-mx-0.5 w-full text-left forced-colors:focus:outline-2 forced-colors:focus:outline-solid forced-colors:focus:-outline-offset-2`;
        button.dataset.variant = isLeafDestructive ? "destructive" : "default";
        button.className = rowBase;
        if (isDisabled) button.dataset.disabled = "";
        button.style.cssText =
          "display:flex;width:100%;min-height:1.75rem;align-items:center;gap:0.5rem;border:0;border-radius:var(--popup-item-radius,8px);background:transparent;padding:0.25rem 0.5rem;color:var(--contrast-foreground);font-family:var(--font-sans,system-ui,sans-serif);font-weight:500;line-height:1.25rem;text-align:left;cursor:default;";
        if (isLeafDestructive) {
          button.style.color = "var(--destructive-foreground)";
        }
        if (isDisabled) {
          button.style.color = "var(--contrast-muted-foreground)";
          button.style.opacity = "0.45";
          button.style.pointerEvents = "none";
        }

        if (typeof item.checked === "boolean") {
          button.setAttribute("role", "menuitemradio");
          button.setAttribute("aria-checked", item.checked ? "true" : "false");
          if (item.checked) {
            button.dataset.selected = "";
            button.style.background = "var(--selected-soft-fill)";
          }
          const check = item.checked ? createContextMenuIconSvg("check", "neutral") : null;
          button.appendChild(check ?? createLeadingSpacer());
        } else if (typeof item.iconImage === "string") {
          const image = document.createElement("img");
          image.src = item.iconImage;
          image.alt = "";
          image.className = "size-4.5 shrink-0 sm:size-4";
          button.appendChild(image);
        } else if (typeof item.icon === "string") {
          const icon = createContextMenuIconSvg(
            item.icon,
            isLeafDestructive ? "destructive" : "neutral",
          );
          if (icon) {
            button.appendChild(icon);
          } else if (hasLeadingVisual) {
            button.appendChild(createLeadingSpacer());
          }
        } else if (hasLeadingVisual) {
          button.appendChild(createLeadingSpacer());
        }

        const label = document.createElement("span");
        label.className = "min-w-0 flex-1 truncate";
        label.textContent = item.label;
        button.appendChild(label);

        if (item.detail) {
          // The comma gives screen readers a pause between label and detail.
          button.setAttribute("aria-label", `${item.label}, ${item.detail}`);
          const detail = document.createElement("span");
          detail.className = "ms-auto shrink-0 ps-4 text-muted-foreground text-xs";
          detail.style.cssText =
            "margin-inline-start:auto;flex-shrink:0;padding-inline-start:1rem;color:var(--contrast-muted-foreground);font-size:0.75rem;";
          detail.textContent = item.detail;
          button.appendChild(detail);
        }
        if (item.shortcut && !hasChildren) {
          const shortcut = document.createElement("span");
          shortcut.className = "ms-auto shrink-0 font-sans text-meta text-dim-foreground";
          shortcut.textContent = item.shortcut;
          button.appendChild(shortcut);
        }

        if (hasChildren) {
          button.setAttribute("aria-haspopup", "menu");
          button.setAttribute("aria-expanded", "false");
          const chevron = createContextMenuIconSvg("chevron-right", "neutral");
          if (chevron) {
            chevron.setAttribute("class", "ms-auto size-3.5 shrink-0 text-muted-foreground");
            chevron.setAttribute("aria-hidden", "true");
            chevron.dataset.contextMenuChevron = "true";
            button.appendChild(chevron);
          }
        }

        if (!isDisabled) {
          let isHovered = false;
          let isFocused = false;
          const updateHighlight = () => {
            const isHighlighted = isHovered || isFocused;
            if (isHighlighted) button.dataset.highlighted = "";
            else delete button.dataset.highlighted;
            button.style.background =
              isHighlighted || item.checked ? "var(--selected-soft-fill)" : "transparent";
            button.style.color = isHighlighted
              ? isLeafDestructive
                ? "var(--destructive-foreground)"
                : "var(--contrast-accent-foreground)"
              : isLeafDestructive
                ? "var(--destructive-foreground)"
                : "var(--contrast-foreground)";
          };
          const openSubmenu = (focusFirstItem = false) => {
            if (submenuTriggerStack[level + 1] !== button || !menuStack[level + 1]) {
              const rect = button.getBoundingClientRect();
              const nextLeft = rect.right + 4;
              const nextTop = rect.top;
              openMenu(item.children!, nextLeft, nextTop, level + 1, button);
              button.setAttribute("aria-expanded", "true");
            }

            const childMenu = menuStack[level + 1];
            if (!childMenu) {
              return;
            }
            if (focusFirstItem) {
              [...childMenu.querySelectorAll<HTMLButtonElement>("button")]
                .find((childButton) => !childButton.disabled)
                ?.focus();
            }
          };
          const activateHover = () => {
            button.focus({ preventScroll: true });
            isHovered = true;
            updateHighlight();
            if (hasChildren) {
              openSubmenu();
            } else {
              closeMenusFromLevel(level + 1);
            }
          };
          // Not mouseenter: Chromium also sends that when a menu opens under a still pointer, and
          // taking focus then would let Enter run an item the user never chose.
          button.addEventListener("mousemove", () => {
            keyboardInteraction = false;
            if (isHovered && isFocused) return;
            const guard = safePolygonByLevel[level];
            if (guard) {
              if (guard.trigger === button) {
                stopSafePolygonFromLevel(level);
                button.focus({ preventScroll: true });
                isHovered = true;
                updateHighlight();
              } else {
                guard.pendingAction = activateHover;
              }
              return;
            }
            activateHover();
          });
          button.addEventListener("mouseleave", (event) => {
            isHovered = false;
            updateHighlight();
            const activeGuard = safePolygonByLevel[level];
            if (activeGuard) {
              if (activeGuard.pendingAction === activateHover) {
                activeGuard.pendingAction = isNodeWithinMenuStack(event.relatedTarget, [menu])
                  ? () => closeMenusFromLevel(level + 1)
                  : null;
              }
              return;
            }
            if (hasChildren && submenuTriggerStack[level + 1] === button) {
              const submenu = menuStack[level + 1];
              if (!submenu || isNodeWithinMenuStack(event.relatedTarget, [submenu])) {
                return;
              }
              const guard: SubmenuSafePolygon = {
                trigger: button,
                pendingAction: isNodeWithinMenuStack(event.relatedTarget, [menu])
                  ? () => closeMenusFromLevel(level + 1)
                  : null,
                stop: () => {},
              };
              safePolygonByLevel[level] = guard;
              const tracker = trackSafePolygon({
                reference: button,
                floating: submenu,
                side: resolveSubmenuSide(button, submenu),
                origin: { x: event.clientX, y: event.clientY },
                leaveEvent: {
                  type: event.type,
                  clientX: event.clientX,
                  clientY: event.clientY,
                  target: event.target,
                  relatedTarget: event.relatedTarget,
                },
                hasOpenChild: () => menuStack.length > level + 2,
                onLand() {
                  if (safePolygonByLevel[level] === guard) {
                    safePolygonByLevel[level] = undefined;
                  }
                },
                onClose() {
                  if (safePolygonByLevel[level] !== guard) return;
                  safePolygonByLevel[level] = undefined;
                  const nextAction = guard.pendingAction;
                  if (nextAction) {
                    nextAction();
                  } else {
                    closeMenusFromLevel(level + 1);
                  }
                },
              });
              if (tracker.active) {
                guard.stop = tracker.stop;
              } else if (safePolygonByLevel[level] === guard) {
                safePolygonByLevel[level] = undefined;
              }
            }
          });
          button.addEventListener("focus", () => {
            isFocused = true;
            updateHighlight();
          });
          button.addEventListener("blur", () => {
            isFocused = false;
            updateHighlight();
          });

          if (hasChildren) {
            button.addEventListener("click", (event) => {
              event.preventDefault();
              stopSafePolygonFromLevel(level);
              openSubmenu(true);
            });
          } else {
            button.addEventListener("click", () => {
              stopSafePolygonFromLevel(level);
              if (canDismissFromPointer) cleanup(item.id);
            });
          }
        }

        inner.appendChild(button);
      }

      menu.appendChild(inner);

      menu.addEventListener("mouseenter", () => {
        if (level > 0) {
          stopSafePolygonFromLevel(level - 1);
        }
        const guard = safePolygonByLevel[level];
        if (guard) {
          guard.pendingAction = () => closeMenusFromLevel(level + 1);
          return;
        }
        closeMenusFromLevel(level + 1);
      });
      // Like a native menu, take thumb Back/Forward presses instead of letting Chromium
      // run the app router's history underneath.
      const swallowThumbButton = (event: MouseEvent) => {
        if (event.button === 3 || event.button === 4) event.preventDefault();
      };
      menu.addEventListener("mousedown", swallowThumbButton);
      menu.addEventListener("mouseup", swallowThumbButton);

      ownerDocument.body.appendChild(menu);
      menuStack[level] = menu;
      submenuTriggerStack[level] = parentTrigger;
      backWatchStack[level] = watchBack(() => closeMenu(level));

      requestAnimationFrame(() => {
        if (!parentTrigger) {
          clampMenuPosition(menu, preferredLeft, preferredTop, view);
          return;
        }
        // A fixed menu near the right edge shrinks to the space left; measure its real width.
        menu.style.width = "max-content";
        const { width } = menu.getBoundingClientRect();
        const roomLeft = parentTrigger.getBoundingClientRect().left - 4;
        const roomRight = view.innerWidth - preferredLeft;
        const flipLeft = width > roomRight && roomLeft > roomRight;
        clampMenuPosition(menu, flipLeft ? roomLeft - width : preferredLeft, preferredTop, view);
      });
    };

    // An inactive window can hold the menu, and reports no blur when the user moves on.
    const stopWatchingInputWindow = onInputWindowChange(onWindowBlur);
    ownerDocument.addEventListener("keydown", onKeyDown, true);
    ownerDocument.addEventListener("pointerdown", onPointerDown, true);
    ownerDocument.addEventListener("contextmenu", onContextMenu, true);
    openMenu(items, position?.x ?? 0, position?.y ?? 0, 0);
    menuButton?.setAttribute("aria-expanded", "true");
    activeContextMenuDismiss = dismiss;
    // A keyboard-opened menu starts on its first action, a pointer-opened one on the menu itself.
    // Without a source, guess from :focus-visible, which screen reader browse mode does not set.
    // Text fields always match :focus-visible, so they say nothing about how the menu opened.
    const openedFromKeyboard =
      source === "keyboard" ||
      (previouslyFocusedElement?.matches(":focus-visible") &&
        !previouslyFocusedElement.matches('input, textarea, select, [contenteditable="true"]'));
    const firstAction = openedFromKeyboard
      ? menuStack[0]?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      : null;
    (firstAction ?? menuStack[0])?.focus({ preventScroll: true });
    ownerDocument.addEventListener("focusin", onFocusIn);
    view.addEventListener("blur", onWindowBlur);

    requestAnimationFrame(() => {
      canDismissFromPointer = true;
    });
  });
}
