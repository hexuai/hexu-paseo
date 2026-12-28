import type { TerminalCell } from "@getpaseo/protocol/messages";
import { PASEO_TERMINAL_STYLE_FLAGS } from "../../../modules/paseo-terminal/contract";
import type { TerminalTheme } from "../../components/terminal-emulator-contract";
import { resolveTerminalThemeColors } from "../terminal-colors";

const CUBE_LEVELS = [0, 0x5f, 0x87, 0xaf, 0xd7, 0xff] as const;
const DEFAULT_COLOR_MODE = 0;
const ANSI_COLOR_MODE = 1;
const INDEXED_COLOR_MODE = 2;
const RGB_COLOR_MODE = 3;
const OPAQUE_BLACK = 0xff000000;
const DIM_ALPHA = 0.65;

/** Colors are unsigned ARGB. A background of 0 is the terminal background. */
export interface ResolvedCellStyle {
  foreground: number;
  background: number;
  flags: number;
}

export interface TerminalCellStyleResolver {
  readonly backgroundColor: number;
  readonly cursorColor: number;
  resolve(cell: TerminalCell, into?: ResolvedCellStyle): ResolvedCellStyle;
}

export const NATIVE_TERMINAL_SELECTION_COLORS = {
  background: 0x472684ff,
} as const;

function build256Palette(ansi: readonly number[]): number[] {
  const palette = Array.from({ length: 256 }, (_, index) => ansi[index] ?? OPAQUE_BLACK);

  for (let red = 0; red < CUBE_LEVELS.length; red += 1) {
    for (let green = 0; green < CUBE_LEVELS.length; green += 1) {
      for (let blue = 0; blue < CUBE_LEVELS.length; blue += 1) {
        const index = 16 + red * 36 + green * 6 + blue;
        palette[index] = rgbColor(
          (CUBE_LEVELS[red] << 16) | (CUBE_LEVELS[green] << 8) | CUBE_LEVELS[blue],
        );
      }
    }
  }

  for (let index = 0; index < 24; index += 1) {
    const value = 8 + index * 10;
    palette[232 + index] = rgbColor((value << 16) | (value << 8) | value);
  }

  return palette;
}

function rgbColor(value: number): number {
  return (OPAQUE_BLACK | (value & 0xffffff)) >>> 0;
}

function withDimAlpha(color: number): number {
  const alpha = (color >>> 24) & 0xff;
  return (((Math.round(alpha * DIM_ALPHA) & 0xff) << 24) | (color & 0xffffff)) >>> 0;
}

function resolveColor(
  value: number | undefined,
  mode: number | undefined,
  fallback: number,
  palette: number[],
): number {
  const resolvedMode = mode ?? DEFAULT_COLOR_MODE;
  const resolvedValue = value ?? 0;

  if (resolvedMode === ANSI_COLOR_MODE || resolvedMode === INDEXED_COLOR_MODE) {
    return palette[resolvedValue] ?? fallback;
  }
  if (resolvedMode === RGB_COLOR_MODE) {
    return rgbColor(resolvedValue);
  }
  return fallback;
}

// cellFlags inlined into resolve(): the frame builder calls resolve once per cell.

export function createTerminalCellStyleResolver(theme: TerminalTheme): TerminalCellStyleResolver {
  const colors = resolveTerminalThemeColors(theme);
  const palette = build256Palette(colors.ansi);
  const { foreground: foregroundColor, background: backgroundColor, cursor: cursorColor } = colors;

  return {
    backgroundColor,
    cursorColor,
    resolve(cell: TerminalCell, into?: ResolvedCellStyle): ResolvedCellStyle {
      const foreground = resolveColor(cell.fg, cell.fgMode, foregroundColor, palette);
      const background = resolveColor(cell.bg, cell.bgMode, backgroundColor, palette);
      const style = into ?? { foreground: 0, background: 0, flags: 0 };
      // cellFlags reads only the attribute fields; inline it here so the per-cell
      // path pays no extra call when the caller reuses one style record.
      let flags = 0;
      if (cell.bold) flags |= PASEO_TERMINAL_STYLE_FLAGS.bold;
      if (cell.italic) flags |= PASEO_TERMINAL_STYLE_FLAGS.italic;
      if (cell.underline) flags |= PASEO_TERMINAL_STYLE_FLAGS.underline;
      if (cell.strikethrough) flags |= PASEO_TERMINAL_STYLE_FLAGS.strikethrough;
      if (cell.dim) flags |= PASEO_TERMINAL_STYLE_FLAGS.dim;
      if (cell.inverse) {
        style.foreground = cell.dim ? withDimAlpha(background) : background;
        style.background = foreground === backgroundColor ? 0 : foreground;
      } else {
        style.foreground = cell.dim ? withDimAlpha(foreground) : foreground;
        style.background = background === backgroundColor ? 0 : background;
      }
      style.flags = flags;
      return style;
    },
  };
}
