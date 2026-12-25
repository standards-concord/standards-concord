/** The box to tick for a property whose values have an order (docs/ordered-lists.md). */
export function OrderTick({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-[var(--accent)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        The order of its values matters
        <span className="block text-xs text-muted">For example, the steps of a recipe or the authors of a paper. Data then gives the values in one list, which can hold a value more than once.</span>
      </span>
    </label>
  );
}
