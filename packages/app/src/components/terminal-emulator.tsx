import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import "@xterm/xterm/css/xterm.css";
import type { ITheme } from "@xterm/xterm";
import { emitTerminalStage } from "@getpaseo/client/internal/terminal-probe";
import type { TerminalEmulatorHandle, TerminalEmulatorProps } from "./terminal-emulator-contract";
import { TerminalEmulatorRuntime } from "../terminal/runtime/terminal-emulator-runtime";
import { encodeTerminalPaste } from "../terminal/runtime/terminal-paste";
import { openExternalUrl } from "../utils/open-external-url";
import { focusWithRetries } from "../utils/web-focus";

const HOST_DIV_STYLE: CSSProperties = {
  flex: 1,
  minHeight: 0,
  minWidth: 0,
  width: "100%",
  height: "100%",
  overflow: "hidden",
  overscrollBehavior: "none",
  paddingTop: 0,
  paddingBottom: 0,
  paddingLeft: 0,
  paddingRight: 0,
};

interface TerminalTouchFocus {
  pointerId: number;
  stopTracking: () => void;
}

declare global {
  interface Window {}
}

export default function TerminalEmulator({
  ref,
  streamKey,
  testId = "terminal-surface",
  terminalTheme,
  scrollbackLines,
  characterWidths,
  allowPaste = true,
  fontFamily,
  fontSize,
  swipeGesturesEnabled = false,
  onSwipeLeft,
  onSwipeRight,
  onFindRequest,
  onFindResult,
  onInput: onDataInput,
  onFocus,
  onResize,
  onTerminalKey,
  onPendingModifiersConsumed,
  onInputModeChange,
  onResolveLocalFileLink,
  onOpenLocalFileLink,
  onOpenExternalUrl,
  onRendererReadyChange,
  onFilePaste,
  pendingModifiers = { ctrl: false, shift: false, alt: false },
  focusRequestToken = 0,
  resizeRequestToken = 0,
}: TerminalEmulatorProps) {
  const onInput = useCallback(
    (data: string) => onDataInput?.({ data, source: "terminal" }),
    [onDataInput],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const runtimeRef = useRef<TerminalEmulatorRuntime | null>(null);
  const mountedThemeRef = useRef<ITheme>(terminalTheme);
  const fontFamilyRef = useRef(fontFamily);
  const fontSizeRef = useRef(fontSize);
  const scrollbackLinesRef = useRef(scrollbackLines);
  scrollbackLinesRef.current = scrollbackLines;
  const characterWidthsRef = useRef(characterWidths);
  characterWidthsRef.current = characterWidths;
  const allowPasteRef = useRef(allowPaste);
  allowPasteRef.current = allowPaste;
  fontFamilyRef.current = fontFamily;
  fontSizeRef.current = fontSize;
  const themeKey = useMemo(() => Object.values(terminalTheme).join("|"), [terminalTheme]);
  const terminalThemeRef = useRef(terminalTheme);
  terminalThemeRef.current = terminalTheme;
  const onRendererReadyChangeRef = useRef(onRendererReadyChange);
  onRendererReadyChangeRef.current = onRendererReadyChange;
  const mountCallbacksRef = useRef({
    onFindRequest,
    onFindResult,
    onInput,
    onResize,
    onTerminalKey,
    onPendingModifiersConsumed,
    onInputModeChange,
    onResolveLocalFileLink,
    onOpenLocalFileLink,
    onOpenExternalUrl: onOpenExternalUrl ?? openExternalUrl,
    onFilePaste,
  });
  mountCallbacksRef.current = {
    onFindRequest,
    onFindResult,
    onInput,
    onResize,
    onTerminalKey,
    onPendingModifiersConsumed,
    onInputModeChange,
    onResolveLocalFileLink,
    onOpenLocalFileLink,
    onOpenExternalUrl: onOpenExternalUrl ?? openExternalUrl,
    onFilePaste,
  };
  const pendingModifiersRef = useRef(pendingModifiers);
  pendingModifiersRef.current = pendingModifiers;

  const pasteText = useCallback((text: string) => {
    if (!allowPasteRef.current || text.length === 0) {
      return;
    }
    mountCallbacksRef.current.onInput?.(
      encodeTerminalPaste({
        text,
        bracketedPaste: runtimeRef.current?.getInputModeState().bracketedPaste ?? false,
      }),
    );
  }, []);

  useImperativeHandle(
    ref,
    (): TerminalEmulatorHandle => ({
      find: {
        setWidgetSize: (size) => runtimeRef.current?.find.setWidgetSize(size),
        search: (query, direction) => runtimeRef.current?.find.search(query, direction),
        clear: () => runtimeRef.current?.find.clear(),
      },
      writeOutput: (data) => {
        emitTerminalStage("terminal-emulator-write-output");
        runtimeRef.current?.write({ data });
      },
      replay: (event) => runtimeRef.current?.replay(event),
      paste: (text) => {
        pasteText(text);
      },
      copySelection: async () => "",
      clear: () => {
        runtimeRef.current?.clear();
      },
      claimSize: () => {
        runtimeRef.current?.resize({ forceClaim: true, shouldClaim: true });
      },
      showKeyboard: () => {
        runtimeRef.current?.resize({ forceClaim: true, shouldClaim: true });
        runtimeRef.current?.focus();
      },
      blur: () => {
        runtimeRef.current?.blur();
      },
    }),
    [pasteText],
  );

  useEffect(() => {
    const nextTheme = terminalThemeRef.current;
    mountedThemeRef.current = nextTheme;
    runtimeRef.current?.setTheme({ theme: nextTheme });
  }, [themeKey]);

  useEffect(() => {
    runtimeRef.current?.setScrollback({ lines: scrollbackLines });
  }, [scrollbackLines]);

  useEffect(() => {
    runtimeRef.current?.setCharacterWidths({ widths: characterWidths });
  }, [characterWidths]);

  useEffect(() => {
    runtimeRef.current?.setAllowPaste(allowPaste);
  }, [allowPaste]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !swipeGesturesEnabled) {
      return () => {};
    }

    const SWIPE_MIN_PX = 22;
    const VERTICAL_CANCEL_PX = 12;
    const HORIZONTAL_DOMINANCE_RATIO = 1.2;

    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;

    const reset = () => {
      activePointerId = null;
      root.removeEventListener("pointermove", onPointerMove);
    };

    const onPointerDown = (event: PointerEvent) => {
      if (!event.isPrimary) {
        return;
      }
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      root.addEventListener("pointermove", onPointerMove, { passive: false });
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerId !== activePointerId) {
        return;
      }

      const dx = event.clientX - startX;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(event.clientY - startY);

      if (absDy >= VERTICAL_CANCEL_PX && absDy > absDx) {
        reset();
        return;
      }

      if (absDx < SWIPE_MIN_PX || absDx / absDy < HORIZONTAL_DOMINANCE_RATIO) {
        return;
      }

      reset();

      if (dx > 0) {
        onSwipeRight?.();
      } else {
        onSwipeLeft?.();
      }

      if (event.cancelable) {
        event.preventDefault();
      }
    };

    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerId === activePointerId) reset();
    };

    root.addEventListener("pointerdown", onPointerDown, { passive: true });
    root.addEventListener("pointerup", onPointerEnd, { passive: true });
    root.addEventListener("pointercancel", onPointerEnd, { passive: true });

    return () => {
      root.removeEventListener("pointerdown", onPointerDown);
      reset();
      root.removeEventListener("pointerup", onPointerEnd);
      root.removeEventListener("pointercancel", onPointerEnd);
    };
  }, [onSwipeLeft, onSwipeRight, swipeGesturesEnabled]);

  useEffect(() => {
    const host = hostRef.current;
    const root = rootRef.current;
    if (!host || !root) {
      return () => {};
    }

    const runtime = new TerminalEmulatorRuntime();
    runtimeRef.current = runtime;
    runtime.setCallbacks({
      callbacks: {
        ...mountCallbacksRef.current,
      },
    });
    runtime.setPendingModifiers({ pendingModifiers: pendingModifiersRef.current });
    runtime.setCharacterWidths({ widths: characterWidthsRef.current });
    runtime.setAllowPaste(allowPasteRef.current);
    runtime.mount({
      root,
      host,
      scrollback: scrollbackLinesRef.current,
      theme: mountedThemeRef.current,
      fontFamily: fontFamilyRef.current,
      fontSize: fontSizeRef.current,
    });
    onRendererReadyChangeRef.current?.({ streamKey, isReady: true });

    return () => {
      runtime.unmount();
      onRendererReadyChangeRef.current?.({ streamKey, isReady: false });
      if (runtimeRef.current === runtime) {
        runtimeRef.current = null;
      }
    };
  }, [streamKey]);

  useEffect(() => {
    runtimeRef.current?.setCallbacks({
      callbacks: {
        onFindRequest,
        onFindResult,
        onInput,
        onResize,
        onTerminalKey,
        onPendingModifiersConsumed,
        onInputModeChange,
        onResolveLocalFileLink,
        onOpenLocalFileLink,
        onFilePaste,
        onOpenExternalUrl: onOpenExternalUrl ?? openExternalUrl,
      },
    });
  }, [
    onFindRequest,
    onFilePaste,
    onFindResult,
    onInput,
    onInputModeChange,
    onOpenExternalUrl,
    onOpenLocalFileLink,
    onPendingModifiersConsumed,
    onResolveLocalFileLink,
    onResize,
    onTerminalKey,
  ]);

  useEffect(() => {
    runtimeRef.current?.setPendingModifiers({ pendingModifiers });
  }, [pendingModifiers]);

  useEffect(() => {
    runtimeRef.current?.setFont({ fontFamily, fontSize });
  }, [fontFamily, fontSize]);

  useEffect(() => {
    if (focusRequestToken <= 0) {
      return () => {};
    }
    runtimeRef.current?.resize({ forceClaim: true, shouldClaim: true });
    return focusWithRetries({
      focus: () => {
        runtimeRef.current?.focus();
      },
      isFocused: () => {
        const root = rootRef.current;
        if (!root) {
          return false;
        }
        const active = typeof document !== "undefined" ? document.activeElement : null;
        return active instanceof HTMLElement && root.contains(active);
      },
    });
  }, [focusRequestToken]);

  useEffect(() => {
    if (resizeRequestToken <= 0) {
      return;
    }
    runtimeRef.current?.resize({ forceClaim: false, shouldClaim: false });
  }, [resizeRequestToken]);

  const showTerminalContextMenu = useCallback(() => {
    const showContextMenu = window.paseoDesktop?.menu?.showContextMenu;
    if (typeof showContextMenu !== "function") {
      return;
    }

    const hasSelection = Boolean(window.getSelection()?.toString());
    void showContextMenu({
      kind: "terminal",
      hasSelection,
    });
  }, []);

  const touchFocusRef = useRef<TerminalTouchFocus | null>(null);
  const clearTouchFocus = useCallback(() => {
    const touch = touchFocusRef.current;
    touchFocusRef.current = null;
    touch?.stopTracking();
    return touch;
  }, []);
  useEffect(
    () => () => {
      clearTouchFocus();
    },
    [clearTouchFocus, streamKey],
  );

  const handleRootPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      onFocus?.();
      clearTouchFocus();
      if (event.pointerType !== "touch") {
        runtimeRef.current?.focus();
        return;
      }
      // Focusing before a touch becomes a tap opens the keyboard during a scroll.
      if (event.isPrimary) {
        const { currentTarget: root, pointerId, clientX: x, clientY: y } = event;
        const onMove = (move: PointerEvent) => {
          if (move.pointerId !== pointerId || Math.hypot(move.clientX - x, move.clientY - y) <= 8) {
            return;
          }
          clearTouchFocus();
          runtimeRef.current?.suppressAutomaticKeyboard();
        };
        root.addEventListener("pointermove", onMove, { passive: true });
        touchFocusRef.current = {
          pointerId,
          stopTracking: () => root.removeEventListener("pointermove", onMove),
        };
      }
    },
    [clearTouchFocus, onFocus],
  );

  const handleRootPointerUp = useCallback(
    (event: ReactPointerEvent) => {
      const touch = clearTouchFocus();
      if (touch?.pointerId === event.pointerId) runtimeRef.current?.focus();
    },
    [clearTouchFocus],
  );

  const handleRootPointerCancel = useCallback(() => {
    clearTouchFocus();
  }, [clearTouchFocus]);

  const handleRootContextMenu = useCallback(
    (event: ReactMouseEvent) => {
      event.preventDefault();
      showTerminalContextMenu();
    },
    [showTerminalContextMenu],
  );

  const rootDivStyle = useMemo<CSSProperties>(
    () => ({
      position: "relative",
      display: "flex",
      width: "100%",
      height: "100%",
      minHeight: 0,
      minWidth: 0,
      backgroundColor: terminalTheme.background,
      overflow: "hidden",
      overscrollBehavior: "none",
      touchAction: "pan-y",
    }),
    [terminalTheme.background],
  );
  return (
    <div
      ref={rootRef}
      data-pmono=""
      data-testid={testId}
      data-terminal-scrollbar-root="true"
      style={rootDivStyle}
      onPointerDown={handleRootPointerDown}
      onPointerUp={handleRootPointerUp}
      onPointerCancel={handleRootPointerCancel}
      onContextMenu={handleRootContextMenu}
    >
      <div ref={hostRef} style={HOST_DIV_STYLE} />
    </div>
  );
}
