/** The parts of the form for rules between properties that follow a link to another record (docs/rules-between-fields.md, "A value of a linked record"). */
import type { ClassView } from '@concord/core/types';
import type { Comparison, LinkedValue } from '@concord/core/field-rules';
import { eitherProperties } from '../lib/valueKinds';
import { linkGroups, linkedClasses, linkedGroups } from '../lib/fieldRuleChoices';
import { useOntology } from '../pages/ontology/Layout';
import { Field, Select } from './ui';
import { type Half, PropertySelect, ValueFields, testOf } from './FieldRuleParts';

/** Where the first value of a comparison is: in the record itself, or in one that it links to. */
export function ComparedFrom({ cls, link, onChange }: { cls: ClassView; link: string; onChange: (link: string) => void }) {
  const { view, label } = useOntology();
  const { own, other } = linkGroups(view.data!, cls.iri, label);
  const options = (links: string[]) => links.map((iri) => <option key={iri} value={iri}>{`The record that “${label(iri)}” links to`}</option>);
  return (
    <Field label="First value comes from">
      <Select value={link} onChange={(e) => onChange(e.target.value)}>
        <option value="">This {label(cls.iri)}</option>
        {own.length > 0 && <optgroup label="A record it links to">{options(own)}</optgroup>}
        {other.length > 0 && <optgroup label="By other properties">{options(other)}</optgroup>}
        {link && ![...own, ...other].includes(link) && options([link])}
      </Select>
    </Field>
  );
}

/** What someone has to know of a rule that follows a link. */
export function LinkNotes({ cls, link, compare }: { cls: ClassView; link: string; compare?: Comparison }) {
  const { view, label } = useOntology();
  const [to] = linkedClasses(view.data!, cls, link);
  const there = to ? label(to) : 'linked record';
  return (
    <div className="space-y-1 text-xs text-muted">
      <p>Every record that “{label(link)}” links to is checked. One that isn’t in the data, or doesn’t give the value, breaks nothing.</p>
      {(compare === 'lessThan' || compare === 'lessThanOrEquals') && <p>The value of the linked record comes first. To say that it comes second, add the rule to {there} instead, if that links to its {label(cls.iri)}.</p>}
    </div>
  );
}

/** Asks for one of some values of a property of the records that a link leads to. */
export function LinkedValueFields({ cls, link, value, kept, onLink, onChange }: { cls: ClassView; link: string; value: Half; kept?: LinkedValue; onLink: (link: string) => void; onChange: (h: Half) => void }) {
  const { view, label } = useOntology();
  const v = view.data!;
  const mixed = new Set(eitherProperties(v).map((p) => p.iri));
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <PropertySelect name="Link to the other record" value={link} groups={linkGroups(v, cls.iri, label)} onChange={onLink} />
        <PropertySelect name="Property of the linked record" value={value.property} groups={linkedGroups(v, cls, link, label)} allow={(iri) => !mixed.has(iri)}
          onChange={(property) => onChange({ ...value, property, ticked: [], lines: '' })} />
      </div>
      <ValueFields value={value} test={testOf(value, v, label)} kept={kept} onChange={onChange} />
      {link && <LinkNotes cls={cls} link={link} />}
    </>
  );
}
