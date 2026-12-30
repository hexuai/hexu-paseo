/**
 * Compiler packages a native build links in (compiler-worker-native.ts). Elsewhere they stay
 * empty and the packages load on first use, off daemon startup.
 */
export const linkedCompilerModules: {
  esbuild?: typeof import("esbuild");
  typescript?: typeof import("typescript");
} = {};
