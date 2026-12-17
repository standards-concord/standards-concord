import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EntailmentReasons } from './EntailmentReasons';

const html = (...args: Parameters<typeof EntailmentReasons>) => renderToStaticMarkup(<>{EntailmentReasons(...args)}</>);
const gained = { rule: 'entailment-added', level: 'major' as const, iri: 'https://example.org/ex#Person', message: 'ex:Person is now entailed to be a subclass of ex:Place, which it was not in 0.1.0, through ex:Venue' };

// A release made major by the reasoner (not by any one change) is shown apart from the notes, which a steward may have written.
describe('EntailmentReasons', () => {
  it('says the changes together alter what existing classes entail, and lists the differences', () => {
    const out = html({ reasons: [gained], prior: '0.1.0' });
    expect(out).toContain('aria-label="What the reasoner found"');
    expect(out).toContain('Together, the changes alter what existing classes entail');
    expect(out).toContain('compared v0.1.0 with this release');
    expect(out).toContain('ex:Person is now entailed to be a subclass of ex:Place');
    expect(out).toContain('entailment-added');
  });

  it('names the previous release in words once published, and shows a note when nothing could be compared', () => {
    expect(html({ reasons: [gained] })).toContain('compared the previous release with this release');
    const note = html({ reasons: [{ rule: 'entailment-unchecked', level: 'patch', message: 'What the two versions entail could not be compared.' }], prior: '0.1.0' });
    expect(note).toContain('could not be compared');
    expect(note).not.toContain('Together, the changes');
  });

  it('shows nothing when no comparison was made', () => {
    expect(html({ reasons: undefined, prior: '0.1.0' })).toBe('');
    expect(html({ reasons: [], prior: '0.1.0' })).toBe('');
  });
});
