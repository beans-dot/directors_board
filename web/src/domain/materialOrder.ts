/** Insertion positions are boundaries in the original list, before removing the dragged file. */
export function materialOrderAtInsertion(ids: string[], fromId: string, insertionIndex: number): string[] {
  const from = ids.indexOf(fromId);
  if (from < 0 || !Number.isInteger(insertionIndex) || insertionIndex < 0 || insertionIndex > ids.length) return ids;
  const next = ids.filter((id) => id !== fromId);
  next.splice(insertionIndex > from ? insertionIndex - 1 : insertionIndex, 0, fromId);
  return next;
}
