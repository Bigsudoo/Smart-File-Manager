/** Preserve the native dialog order and the single-selection compatibility field. */
export function formatDirectoryPick(canceled: boolean, filePaths: readonly string[], multi: boolean) {
  const paths = canceled ? [] : multi ? [...filePaths] : filePaths.slice(0, 1)
  return { canceled: paths.length === 0, path: multi ? null : paths[0] ?? null, paths }
}
