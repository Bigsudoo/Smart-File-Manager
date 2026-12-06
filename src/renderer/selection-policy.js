globalThis.isSelectedByDefault = (item) =>
  item.status === 'pending' && (item.confidenceTier === 'high' || item.confidenceTier === 'medium')
