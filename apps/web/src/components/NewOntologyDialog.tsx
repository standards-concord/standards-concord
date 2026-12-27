import { useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { w3idNameProblem, type GovernanceTemplateId } from '@concord/shared';
import { api, type W3idNameCheck } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { useOntologies } from '../lib/ontologies';
import { useSession } from '../lib/session';
import { PROFILE_HINT } from '../lib/profile';
import { DemoAccountNotice } from './DemoAccountNotice';
import { LicenceFields, type LicenceAnswer } from './LicenceSetting';
import { OntologyDetailsFields } from './OntologyDetails';
import { Button, Dialog, Field, InlineError, Input, Select, Textarea } from './ui';

/** Whom each policy suits, as in docs/running-a-group.md. The server uses Steward-led when none is chosen. */
const DEFAULT_POLICY: GovernanceTemplateId = 'steward-led';
const SUITS: Partial<Record<string, string>> = {
  'solo-maintainer': 'One person',
  'steward-led': 'A small team with early drafts',
  'lazy-consensus': 'A group that trusts silence',
  'working-group': 'Several organisations',
  'w3c-process': 'People used to the W3C Process',
  'membership-vote': 'Groups where every member decides',
  'odi-stewarded': 'Standards an outside body watches',
};

export function NewOntologyDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const ontologies = useOntologies();
  const templates = useAsync(() => api.governanceTemplates(), []);
  const user = useSession().session?.user;
  const [form, setForm] = useState({ title: '', prefix: '', description: '', domain: '', governanceTemplate: DEFAULT_POLICY, creditCreator: false, profile: false, turtle: '', namespace: '', license: '', licence: 'address' as LicenceAnswer });
  const [fromFile, setFromFile] = useState(false);
  // Where its terms will live: Concord's shared w3id.org directory, a w3id.org name of its own, or an address they control.
  const [addressKind, setAddressKind] = useState<'concord' | 'w3id' | 'own'>('concord');
  const [w3idName, setW3idName] = useState('');
  const [w3idCheck, setW3idCheck] = useState<W3idNameCheck & { name: string }>();
  const typedName = w3idName.trim().toLowerCase();
  const nameProblem = typedName ? w3idNameProblem(typedName) : undefined;
  useEffect(() => {
    if (addressKind !== 'w3id' || !typedName || nameProblem) return;
    let stale = false;
    // Asked once typing pauses, so each keystroke doesn't ask GitHub.
    const t = setTimeout(() => void api.checkW3idName(typedName).then((r) => !stale && setW3idCheck({ ...r, name: typedName }), () => !stale && setW3idCheck({ state: 'unknown', message: 'Concord couldn’t check the name just now.', name: typedName })), 400);
    return () => { stale = true; clearTimeout(t); };
  }, [addressKind, typedName, nameProblem]);
  const checked = w3idCheck?.name === typedName ? w3idCheck : undefined;
  const [fileError, setFileError] = useState<string>();
  // What was read differently from how the file says it: shown before the new ontology opens.
  const [made, setMade] = useState<{ id: string; notes: string[] }>();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const create = useAction(async () => {
    const o = await api.createOntology({
      title: form.title.trim(),
      prefix: form.prefix.trim(),
      description: form.description.trim(),
      domain: form.domain.trim() || undefined,
      governanceTemplate: form.governanceTemplate,
      creditCreator: form.creditCreator,
      profile: form.profile,
      namespace: fromFile || addressKind === 'own' ? form.namespace.trim() || undefined : undefined,
      ...(!fromFile && addressKind === 'w3id' && { w3idName: typedName }),
      ...(fromFile && { turtle: form.turtle, ...(form.licence === 'address' ? { license: form.license.trim() || undefined } : { licenseStatus: form.licence }) }),
    });
    if (o.importNotes?.length) setMade({ id: o.id, notes: o.importNotes });
    else {
      onClose();
      nav(`/o/${o.id}`);
    }
    // In the background: the list counts every ontology, and the new one's first validation can be slow.
    void ontologies.reload();
  });
  const readFile = async (file?: File) => {
    setFileError(undefined);
    if (!file) return;
    setForm((f) => ({ ...f, turtle: '' }));
    // The server's limit is on the whole request, so a little under it.
    if (file.size > 3_500_000) return setFileError('That file is larger than 3.5 MB, which is more than Concord can take.');
    const turtle = await file.text();
    setForm((f) => ({ ...f, turtle }));
  };
  const address = form.namespace.trim();
  const hintId = useId();
  // A description is needed from the start: without one in the ontology file, every change fails its checks.
  const needed = [!form.title.trim() && 'a title', !form.prefix.trim() && 'a prefix', !form.description.trim() && 'a description', fromFile && !form.turtle.trim() && 'the ontology file', !fromFile && addressKind === 'w3id' && (!typedName || nameProblem || checked?.state === 'taken') && 'a w3id.org name that is free'].filter((x): x is string => !!x);
  const missing = needed.length ? `Add ${needed.length > 1 ? `${needed.slice(0, -1).join(', ')} and ${needed[needed.length - 1]}` : needed[0]} to continue.` : undefined;
  const chosen = templates.data?.find((t) => t.templateId === form.governanceTemplate);
  const autoPrefix = (title: string) =>
    title
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .join('')
      .toLowerCase()
      .slice(0, 6);
  if (made)
    return (
      <Dialog open={open} onClose={onClose} title="Your ontology is ready" footer={<Button variant="primary" onClick={() => { onClose(); nav(`/o/${made.id}`); }}>Open the ontology</Button>}>
        <div className="space-y-3 text-sm">
          <p>Concord read part of the file differently from how it was written, so check {made.notes.length > 1 ? 'these' : 'this'}:</p>
          <ul className="list-disc space-y-2 pl-5">{made.notes.map((n) => <li key={n} className="break-words">{n}</li>)}</ul>
        </div>
      </Dialog>
    );
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New ontology"
      footer={
        <>
          {/* Down here it is seen whatever part of the form is on show. */}
          {!!create.error && <div className="w-full"><InlineError error={create.error} /></div>}
          {missing && <p id={hintId} className="w-full text-sm text-muted">{missing}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.pending} disabled={!!missing} aria-describedby={missing ? hintId : undefined} onClick={() => void create.run()}>
            Create ontology
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <DemoAccountNotice returnTo="/" shared="Anyone trying the demo can act as them, so anyone could run the group of an ontology you create now. Sign in as yourself first to run it yourself.">If you create an ontology with it, nobody can run the group once you sign out or clear this browser’s data.</DemoAccountNotice>
        <OntologyDetailsFields creating value={form} onChange={(field, value) => setForm((f) => ({ ...f, [field]: value, ...(field === 'title' && { prefix: f.prefix && f.prefix !== autoPrefix(f.title) ? f.prefix : autoPrefix(value) }) }))} afterTitle={<Field label={<>Prefix <span className="text-muted">(required)</span></>} hint="Short namespace prefix used in CURIEs, e.g. vol:Shift">
          <Input required aria-required="true" value={form.prefix} onChange={set('prefix')} placeholder="vol" pattern="[a-z][a-z0-9\-]*" />
        </Field>} />
        <div className="text-sm">
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--accent)]" aria-describedby={`${hintId}-file`} checked={fromFile} onChange={(e) => setFromFile(e.target.checked)} />
            Start from an ontology I already have
          </label>
          <p id={`${hintId}-file`} className="ml-6 text-xs text-muted">Its terms, addresses and metadata are kept. The details above fill in what the file leaves out.</p>
        </div>
        {!fromFile && (
          <fieldset className="space-y-2 text-sm">
            <legend className="mb-1 font-medium">Its web address</legend>
            <label className="flex items-start gap-2">
              <input type="radio" name={`${hintId}-address`} className="mt-1" checked={addressKind === 'concord'} onChange={() => setAddressKind('concord')} />
              <span>A Concord address<span className="block text-xs text-muted">https://w3id.org/concord/ and its short name. It works straight away.</span></span>
            </label>
            <label className="flex items-start gap-2">
              <input type="radio" name={`${hintId}-address`} className="mt-1" checked={addressKind === 'w3id'} onChange={() => setAddressKind('w3id')} />
              <span>A w3id.org name of its own<span className="block text-xs text-muted">Such as https://w3id.org/dpv. w3id.org’s volunteers have to accept it, which takes days and needs a GitHub account; until then the address doesn’t open. They may turn down a project that has nothing published yet.</span></span>
            </label>
            {addressKind === 'w3id' && (
              <div className="ml-6 space-y-1">
                <Field label="Name on w3id.org" hint="Use your project’s own name, not a general word.">
                  <Input value={w3idName} onChange={(e) => setW3idName(e.target.value)} placeholder="plots" spellCheck={false} autoCapitalize="off" aria-describedby={`${hintId}-w3id-verdict`} aria-invalid={!!typedName && (!!nameProblem || checked?.state === 'taken')} />
                </Field>
                <p className="text-xs" aria-live="polite" id={`${hintId}-w3id-verdict`}>
                  {!typedName ? null : nameProblem ? <span className="text-danger">{nameProblem}</span> : !checked ? <span className="text-muted">Checking…</span> : checked.state === 'free' ? <span className="text-ok">https://w3id.org/{typedName} is free.</span> : <span className={checked.state === 'taken' ? 'text-danger' : 'text-muted'}>{checked.message}</span>}
                </p>
              </div>
            )}
            <label className="flex items-start gap-2">
              <input type="radio" name={`${hintId}-address`} className="mt-1" checked={addressKind === 'own'} onChange={() => setAddressKind('own')} />
              <span>An address you control<span className="block text-xs text-muted">Concord publishes a page for it, but only you can send visitors there.</span></span>
            </label>
            {addressKind === 'own' && (
              <Field
                className="ml-6"
                label="Web address for its terms"
                hint={/^https?:\/\/[^/]+./i.test(address) ? `A term will be ${address}${/[#/]$/.test(address) ? '' : '#'}Shift.` : 'Such as https://example.org/vol#'}
              >
                <Input type="url" value={form.namespace} onChange={set('namespace')} placeholder="https://example.org/vol#" spellCheck={false} />
              </Field>
            )}
            <p className="text-xs text-muted">The address can’t be changed later.</p>
          </fieldset>
        )}
        {fromFile && (
          <div className="space-y-4 border-l-2 border-line pl-4">
            <Field label="Choose a file">
              <Input type="file" accept=".ttl,.turtle,.owl,.rdf,.xml,text/turtle,application/rdf+xml" onChange={(e) => void readFile(e.target.files?.[0])} />
            </Field>
            {fileError && <p role="alert" className="text-sm text-danger">{fileError}</p>}
            <Field label="Or paste it here" hint="OWL in Turtle or RDF/XML. Leave SHACL shapes out: Concord writes those from the ontology.">
              <Textarea rows={6} className="font-mono text-xs" value={form.turtle} onChange={set('turtle')} spellCheck={false} />
            </Field>
            <LicenceFields
              answer={form.licence}
              address={form.license}
              onAnswer={(licence) => setForm((f) => ({ ...f, licence }))}
              onAddress={(license) => setForm((f) => ({ ...f, license }))}
              question="If the file names no licence, do you know what it is?"
              addressLabel="Licence, if the file has none"
              addressHint="The address of the licence people may use the ontology under."
              noneLabel="It has no licence"
            />
            <Field label="Namespace (optional)" hint="Only needed if Concord can’t tell which terms are the ontology’s own.">
              <Input value={form.namespace} onChange={set('namespace')} placeholder="https://example.org/vol#" />
            </Field>
          </div>
        )}
        <div className="text-sm">
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--accent)]" aria-describedby={`${hintId}-profile`} checked={form.profile} onChange={(e) => setForm((f) => ({ ...f, profile: e.target.checked }))} />
            This is a profile of other vocabularies
          </label>
          <p id={`${hintId}-profile`} className="ml-6 text-xs text-muted">{PROFILE_HINT} You can change this later.</p>
        </div>
        <Field label="Governance policy" hint="W3C Working Group is one of several example templates. You can change any rule on the Governance page.">
          <Select value={form.governanceTemplate} onChange={set('governanceTemplate')} disabled={!templates.data}>
            {/* Grouped so that each choice says whom it suits before anyone picks it. */}
            {templates.data?.map((t) => (
              <optgroup key={t.templateId} label={`${SUITS[t.templateId] ?? 'Other'}${t.templateId === DEFAULT_POLICY ? ' (the default)' : ''}`}>
                <option value={t.templateId}>{t.name}</option>
              </optgroup>
            ))}
          </Select>
        </Field>
        {templates.error ? <InlineError error={templates.error} /> : null}
        {chosen && <p className="rounded-lg bg-surface-2 p-3 text-xs text-muted">{chosen.description}</p>}
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1 size-4 accent-[var(--accent)]"
            checked={form.creditCreator}
            onChange={(e) => setForm((f) => ({ ...f, creditCreator: e.target.checked }))}
            data-testid="credit-creator"
          />
          <span>
            Credit me as the creator
            <span className="block text-xs text-muted">
              {form.creditCreator
                ? `“${user?.name ?? 'Your name'}” is shown publicly on the ontology’s page and in its metadata, before any release.`
                : 'No creator is listed. You can add creators later in the ontology’s metadata.'}
            </span>
          </span>
        </label>
      </div>
    </Dialog>
  );
}
