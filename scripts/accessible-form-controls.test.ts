import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

import {
  getCustomFieldValueLabel,
  getDomainFilterLabel,
  getDomainInputLabel,
  getDomainRuleToggleLabel,
  getSelectItemLabel,
  getSendsSearchLabel,
  getVaultSearchLabel,
  getWebsiteMatchLabel,
  getWebsiteUriLabel,
} from '../webapp/src/lib/accessible-labels';

test('accessible label helpers return non-empty localized labels and handle fallbacks', () => {
  assert.equal(getSelectItemLabel('GitHub'), 'Select GitHub');
  assert.equal(getSelectItemLabel('   '), 'Select (No Name)');
  assert.equal(getSelectItemLabel(null), 'Select (No Name)');

  assert.equal(getVaultSearchLabel(42), 'Search within 42 items...');
  assert.equal(getSendsSearchLabel(), 'Search sends...');
  assert.equal(getDomainFilterLabel(), 'Search domains');

  assert.equal(getDomainInputLabel(0), 'Domain 1');
  assert.equal(getDomainInputLabel(2), 'Domain 3');

  assert.equal(getDomainRuleToggleLabel(['example.com', 'example.org']), 'Enable example.com, example.org');
  assert.equal(getDomainRuleToggleLabel(['', '   ']), 'Enabled');

  assert.equal(getWebsiteUriLabel(0), 'Website 1');
  assert.equal(getWebsiteMatchLabel(1), 'Match detection for website 2');

  assert.equal(getCustomFieldValueLabel('PIN'), 'Value for PIN');
  assert.equal(getCustomFieldValueLabel('   '), 'Field Value');
  assert.equal(getCustomFieldValueLabel(undefined), 'Field Value');
});

function typeCheckSnippet(snippet: string): readonly ts.Diagnostic[] {
  const webappConfigPath = path.resolve('webapp/tsconfig.json');
  const configFile = ts.readConfigFile(webappConfigPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(webappConfigPath));
  const virtualFile = path.resolve('webapp/src/__accessible_controls_typecheck__.tsx');

  const host = ts.createCompilerHost(parsed.options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (path.resolve(fileName) === virtualFile) {
      return ts.createSourceFile(fileName, snippet, languageVersion, true, ts.ScriptKind.TSX);
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };
  host.fileExists = (fileName) => path.resolve(fileName) === virtualFile || originalFileExists(fileName);
  host.readFile = (fileName) => (path.resolve(fileName) === virtualFile ? snippet : originalReadFile(fileName));

  const program = ts.createProgram([virtualFile], parsed.options, host);
  const sourceFile = program.getSourceFile(virtualFile);
  assert.ok(sourceFile);
  return ts.getPreEmitDiagnostics(program, sourceFile);
}

test('TypeScript rejects shared form primitives rendered without required accessible label props', () => {
  const invalidCases: Array<[string, string]> = [
    [
      'RowSelectionCheckbox without ariaLabel/ariaLabelledBy',
      `import { RowSelectionCheckbox } from '@/components/AccessibleFormControls';
       export const el = <RowSelectionCheckbox checked={false} />;`,
    ],
    [
      'AccessibleSearchInput without ariaLabel/ariaLabelledBy',
      `import { AccessibleSearchInput } from '@/components/AccessibleFormControls';
       export const el = <AccessibleSearchInput value="" />;`,
    ],
    [
      'AccessibleInput without ariaLabel/ariaLabelledBy',
      `import { AccessibleInput } from '@/components/AccessibleFormControls';
       export const el = <AccessibleInput value="" />;`,
    ],
    [
      'AccessibleSelect without ariaLabel/ariaLabelledBy',
      `import { AccessibleSelect } from '@/components/AccessibleFormControls';
       export const el = <AccessibleSelect value="" />;`,
    ],
    [
      'AccessibleTextarea without ariaLabel/ariaLabelledBy',
      `import { AccessibleTextarea } from '@/components/AccessibleFormControls';
       export const el = <AccessibleTextarea value="" />;`,
    ],
    [
      'LabeledField without label',
      `import { LabeledField } from '@/components/AccessibleFormControls';
       export const el = <LabeledField>{(id) => <input id={id} />}</LabeledField>;`,
    ],
    [
      'CheckboxGroup without legend',
      `import { CheckboxGroup } from '@/components/AccessibleFormControls';
       export const el = <CheckboxGroup options={[]} />;`,
    ],
  ];

  for (const [name, snippet] of invalidCases) {
    const diagnostics = typeCheckSnippet(snippet);
    assert.ok(diagnostics.length > 0, `Expected TypeScript error for: ${name}`);
  }

  const validSnippet = `
    import {
      AccessibleInput,
      AccessibleSearchInput,
      AccessibleSelect,
      AccessibleTextarea,
      CheckboxGroup,
      LabeledField,
      RowSelectionCheckbox,
    } from '@/components/AccessibleFormControls';

    export const valid = (
      <div>
        <RowSelectionCheckbox checked={false} ariaLabel="Select item" />
        <RowSelectionCheckbox checked={true} ariaLabelledBy="item-title" />
        <AccessibleSearchInput value="" ariaLabel="Search items" />
        <AccessibleInput value="" ariaLabel="Domain 1" />
        <AccessibleSelect value="" ariaLabel="Match detection" />
        <AccessibleTextarea value="" ariaLabel="Field value" />
        <LabeledField label="Secret">{(id) => <input id={id} />}</LabeledField>
        <CheckboxGroup legend="Options" options={[]} />
      </div>
    );
  `;
  const validDiagnostics = typeCheckSnippet(validSnippet);
  assert.equal(validDiagnostics.length, 0, validDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
});
