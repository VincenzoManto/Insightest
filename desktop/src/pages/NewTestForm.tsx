import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Film, Hourglass, Save, Video } from 'lucide-react';
import { useAuth } from '../state/AuthContext';
import { t } from '../i18n';
import type { Project, TestSummary } from '../types';
import { AiTestAssistant } from './AiTestAssistant';
import { builderTestFromRecordedSteps, serializeBuilderTest } from '../stepModel';

// Mirrors PlaywrightBuilder's DEFAULT_PRIORITY (electron/pwBuilder.js): the default when the
// project has no selector_priority of its own yet (new tests have no project context here).
const DEFAULT_SELECTOR_PRIORITY = ['xpath', 'generalSelector', 'text', 'id'];

const template = (): string => `import { test, expect } from '@playwright/test';

test('${t('describe the test here').replace(/'/g, "\\'")}', async ({ page }) => {
  await page.goto('https://example.com');
  await expect(page).toHaveTitle(/Example/);
});
`;

export function NewTestForm({
  project,
  onCancel,
  onCreated,
}: {
  project: Project;
  onCancel: () => void;
  onCreated: () => void;
}): React.ReactElement {
  const { api } = useAuth();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [prompt, setPrompt] = useState('');
  const [code, setCode] = useState(template);
  const [steps, setSteps] = useState<unknown[] | null>(null);
  const codeRef = useRef<HTMLTextAreaElement>(null);
  const [waitMs, setWaitMs] = useState(1000);
  const [recordUrl, setRecordUrl] = useState('https://');
  const [recording, setRecording] = useState(false);
  const [jamText, setJamText] = useState('');
  const [jamToken, setJamToken] = useState<string>(() => {
    try {
      return localStorage.getItem('insightest.jamToken') ?? '';
    } catch {
      return '';
    }
  });
  const [jamImporting, setJamImporting] = useState(false);
  const [jamWarnings, setJamWarnings] = useState<string[]>([]);
  const [jamUseVideo, setJamUseVideo] = useState(true);
  const [jamProgress, setJamProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [otherTests, setOtherTests] = useState<TestSummary[]>([]);
  const [dependsOnTestId, setDependsOnTestId] = useState<number | null>(null);

  useEffect(() => {
    api
      .get<{ tests: TestSummary[] }>(`/projects/${project.id}/tests`)
      .then((res) => setOtherTests(res.tests))
      .catch(() => setOtherTests([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  async function record(): Promise<void> {
    setError(null);
    setRecording(true);
    try {
      const recordedSteps = await window.insightest.playwright.recordBuilderSteps(recordUrl);
      if (recordedSteps && recordedSteps.length) {
        // Converts the recorded actions straight into PlaywrightBuilder steps (pw.click/pw.select2/...),
        // with each one's live-DOM selector candidates already classified -- the same format the Step
        // Editor and pwBuilder.js engine understand, instead of raw page.locator(...) codegen output.
        const parsed = builderTestFromRecordedSteps(recordedSteps, name.trim() || t('describe the test here'));
        const { code: builderCode, steps: builderSteps } = serializeBuilderTest(parsed, DEFAULT_SELECTOR_PRIORITY);
        setCode(builderCode);
        setSteps(builderSteps);
      } else {
        setError(t('No actions recorded (browser closed without interacting)'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Error while recording'));
    } finally {
      setRecording(false);
    }
  }

  /** Builds the test straight from Jam.dev recordings: events -> pw.* steps, no AI involved. */
  async function importFromJam(): Promise<void> {
    const urls = [...new Set(jamText.match(/https?:\/\/(?:www\.)?jam\.dev\/c\/[A-Za-z0-9-]+/g) ?? [])];
    setError(null);
    setJamWarnings([]);
    if (!urls.length) {
      setError(t('No valid Jam link found (expected https://jam.dev/c/...).'));
      return;
    }
    try {
      localStorage.setItem('insightest.jamToken', jamToken.trim());
    } catch {
      /* per-device convenience only */
    }
    setJamImporting(true);
    const unsubscribe = window.insightest.playwright.onProgress((line) => setJamProgress(line));
    try {
      const result = await window.insightest.playwright.importJam(urls, jamToken, jamUseVideo);
      if (!result.steps.length) {
        setError(t('No user action found in the Jam.'));
        setJamWarnings(result.warnings);
        return;
      }
      const testName = name.trim() || result.title || t('describe the test here');
      if (!name.trim() && result.title) setName(result.title);
      const parsed = builderTestFromRecordedSteps(result.steps, testName);
      const { code: builderCode, steps: builderSteps } = serializeBuilderTest(parsed, DEFAULT_SELECTOR_PRIORITY);
      setCode(builderCode);
      setSteps(builderSteps);
      setJamWarnings(result.warnings);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Error while importing from Jam'));
    } finally {
      unsubscribe();
      setJamProgress(null);
      setJamImporting(false);
    }
  }

  /** Inserts an explicit wait step at the textarea's cursor (or at the end), for apps that need a moment before reacting. */
  function insertWaitStep(): void {
    const line = `  await page.waitForTimeout(${waitMs});\n`;
    const el = codeRef.current;
    if (!el) {
      setCode((prev) => prev + line);
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    setCode((prev) => prev.slice(0, start) + line + prev.slice(end));
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = start + line.length;
    });
  }

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    setError(null);
    if (!name.trim() || !code.trim()) {
      setError(t('Name and Playwright code are required'));
      return;
    }
    setSaving(true);
    try {
      await api.post(`/projects/${project.id}/tests`, {
        name,
        description: description || null,
        prompt: prompt || null,
        playwright_code: code,
        steps: steps || undefined,
        depends_on_test_id: dependsOnTestId,
      });
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('Unknown error'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="animate-fade-up mx-auto max-w-[860px]">
      <div className="screen-header">
        <div className="flex items-center gap-3">
          <button type="button" className="secondary icon" onClick={onCancel} title={t('Back')}>
            <ArrowLeft size={16} />
          </button>
          <h1 className="screen-title">{t('New test')}</h1>
        </div>
        <div className="flex gap-2">
          <button type="button" className="secondary" onClick={onCancel}>
            {t('Cancel')}
          </button>
          <button type="submit" disabled={saving}>
            <Save size={15} /> {saving ? t('Saving…') : t('Save test')}
          </button>
        </div>
      </div>
      {error && <div className="error-banner">{error}</div>}
      <div className="card flex flex-col gap-4">
        <label className="field">
          {t('Test name')}
          <input value={name} onChange={(e) => setName(e.target.value)} className="w-full" />
        </label>
        <label className="field">
          {t('Steps description')}
          <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} className="w-full" />
        </label>
        <label className="field">
          {t('Descriptive prompt (also used by Jev/browser-use for self-healing)')}
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={3} className="w-full" />
        </label>
        <label className="field">
          {t('Run first (same session/browser)')}
          <select value={dependsOnTestId ?? ''} onChange={(e) => setDependsOnTestId(e.target.value ? Number(e.target.value) : null)} className="w-full">
            <option value="">{t('(none)')}</option>
            {otherTests.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        <AiTestAssistant
          mode="generate"
          project={project}
          onCode={(generated, dependsOn) => {
            setCode(generated);
            setSteps(null);
            const prerequisite = dependsOn ? otherTests.find((o) => o.name === dependsOn) : undefined;
            if (prerequisite) setDependsOnTestId(prerequisite.id);
          }}
        />
        <div className="field">
          {t('Record a test in the browser (Playwright codegen)')}
          <div className="flex gap-2">
            <input value={recordUrl} onChange={(e) => setRecordUrl(e.target.value)} placeholder={t('https://example.com')} className="min-w-0 flex-1" />
            <button type="button" onClick={record} disabled={recording}>
              <Video size={15} /> {recording ? t('Recording… (close the browser to finish)') : t('Record')}
            </button>
          </div>
        </div>
        <div className="field">
          {t('Create from Jam.dev')}
          <span className="text-xs font-normal text-ink-muted">
            {t('Paste one or more Jam links (one per line): the test replays the recorded flow with the data entered in the Jam; where a value is missing it uses the first available one (e.g. the first select2 option).')}
          </span>
          <textarea value={jamText} onChange={(e) => setJamText(e.target.value)} rows={2} placeholder="https://jam.dev/c/…" className="w-full font-mono text-xs" />
          <div className="flex gap-2">
            <input
              type="password"
              value={jamToken}
              onChange={(e) => setJamToken(e.target.value)}
              placeholder={t('Jam personal access token')}
              className="min-w-0 flex-1"
            />
            <button type="button" onClick={importFromJam} disabled={jamImporting}>
              <Film size={15} /> {jamImporting ? t('Importing…') : t('Import from Jam')}
            </button>
          </div>
          <label className="flex items-center gap-2 text-xs font-normal text-ink-muted">
            <input type="checkbox" checked={jamUseVideo} onChange={(e) => setJamUseVideo(e.target.checked)} className="!w-auto" />
            {t('Read the missing values from the Jam video (local OCR: e.g. the option chosen in a select2)')}
          </label>
          {jamImporting && jamProgress && <span className="text-xs font-normal text-ink-muted">{jamProgress}</span>}
          {jamWarnings.length > 0 && (
            <ul className="list-disc pl-5 text-xs font-normal text-ink-muted">
              {jamWarnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
        </div>
        <div className="field">
          {t('Playwright code')}
          <div className="flex flex-wrap items-center gap-2">
            <Hourglass size={13} className="text-ink-muted" />
            <input
              type="number"
              min={0}
              step={100}
              value={waitMs}
              onChange={(e) => setWaitMs(Math.max(0, Number(e.target.value) || 0))}
              className="!w-20 !py-1 !text-xs"
            />
            <span className="text-xs text-ink-muted">ms</span>
            <button type="button" className="secondary sm" onClick={insertWaitStep}>
              <Hourglass size={13} /> {t('Insert wait step')}
            </button>
            <span className="text-xs font-normal text-ink-muted">{t('(useful when the app does not respond right away)')}</span>
          </div>
          <textarea
            ref={codeRef}
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              // Manual edits invalidate the recorded steps (they're positionally aligned to
              // the action calls the augmentation pass actually saw), so drop them rather
              // than save fallback selectors for actions that may no longer match.
              setSteps(null);
            }}
            rows={16}
            spellCheck={false}
            className="w-full font-mono text-xs"
          />
        </div>
      </div>
    </form>
  );
}
