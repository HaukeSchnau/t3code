import { useGT } from "gt-react-native";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigation, useNavigationState } from "@react-navigation/native";
import { BackHandler, Keyboard, type TextInputInstance } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { useWorkspaceConnectionState } from "../../../state/workspace";
import { useHardwareKeyboardCommand } from "../../keyboard/hardwareKeyboardCommands";
import { WorkspaceBrandTitle } from "./WorkspaceBrandTitle";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";
import { useRememberThreadSearch } from "../../home/useThreadSearchHistory";
import {
  workspaceListFilterIcon,
  type WorkspaceListHeaderProps,
} from "./WorkspaceListHeader.types";

export function WorkspaceListHeader(props: WorkspaceListHeaderProps) {
  const gt = useGT();
  const navigation = useNavigation();
  const workspace = useWorkspaceTabControls();
  const threadsSelected = useWorkspaceTabsSelector((state) => state.selectedTab === "threads");
  const isTabActive = workspace?.isTabActive;
  const homeFocused = useNavigationState((state) => state.routes[state.index]?.name === "Home");
  const listFocused = homeFocused && (workspace === null || threadsSelected === true);
  const connectionState = useWorkspaceConnectionState();
  const { search, sidebar } = props;
  const onSearchQueryChange = search.onChangeText;
  const searchInputRef = useRef<TextInputInstance>(null);
  const rememberSearch = useRememberThreadSearch();
  const [searchOpen, setSearchOpen] = useState(() => search.value.length > 0);
  const searching = searchOpen || search.value.length > 0;
  // Registered once: the newest handler takes Cmd+F first, and re-registering on
  // every render would take it from an open thread's find.
  const latest = useRef(props);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the once-registered handler's props current; refs must not be written during render.
  useLayoutEffect(() => {
    latest.current = props;
  });
  const openSearch = useCallback(() => {
    latest.current.sidebar?.onRequestVisibility();
    setSearchOpen(true);
    latest.current.search.onActiveChange?.(true);
    return true;
  }, []);
  useHardwareKeyboardCommand("focusSearch", openSearch);

  const closeSearch = () => {
    rememberSearch(search.value);
    onSearchQueryChange("");
    setSearchOpen(false);
    search.onActiveChange?.(false);
    Keyboard.dismiss();
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to BackHandler while searching to close search on Android back
  useEffect(() => {
    if (!searching || !listFocused) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Frozen Home screens can keep effects alive after a detail route opens.
      const state = navigation.getState();
      if (
        !state ||
        state.routes[state.index]?.name !== "Home" ||
        isTabActive?.("threads") === false
      )
        return false;
      if (Keyboard.isVisible()) Keyboard.dismiss();
      else closeSearch();
      return true;
    });
    return () => subscription.remove();
  }, [closeSearch, searching, listFocused, navigation, isTabActive]);

  return (
    <AppBar
      title="T3 Code"
      titleContent={
        <WorkspaceBrandTitle
          accessibilityLabel={props.accessibilityLabel}
          onOpenEnvironments={props.onOpenEnvironments}
        />
      }
      search={{
        inputRef: searchInputRef,
        value: search.value,
        onChangeText: (value) => {
          if (searching && !searchOpen) {
            setSearchOpen(true);
            search.onActiveChange?.(true);
          }
          onSearchQueryChange(value);
        },
        placeholder: search.placeholder,
        accessibilityLabel: search.accessibilityLabel,
        active: searching,
        onOpen: openSearch,
        onClose: closeSearch,
        onSubmit: () => rememberSearch(search.value),
        onClear: () => {
          rememberSearch(search.value);
          setSearchOpen(true);
          search.onActiveChange?.(true);
        },
      }}
      menus={
        connectionState.hasConnections
          ? [
              {
                title: gt`Filter threads`,
                icon: workspaceListFilterIcon(props.filter.customized),
                items: props.filter.items,
              },
            ]
          : undefined
      }
    />
  );
}
