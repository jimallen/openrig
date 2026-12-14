export function scoreEvents(events, config) {
  const kept = events
    .filter((evt) => evt.weight >= config.minWeight)
    .slice(0, config.maxItems);
  const totalWeight = kept.reduce((acc, evt) => acc + Number(evt.weight), 0);
  return {
    ids: kept.map((evt) => evt.id),
    totalWeight,
  };
}
