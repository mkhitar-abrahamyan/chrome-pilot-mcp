import type { DiagnosticsDelta, RecordedStep } from './types.js';

const MAX_STEPS = 500;

export class ActionRecorder {
  private steps: RecordedStep[] = [];
  private envVars = new Set<string>();

  record(step: Omit<RecordedStep, 'timestamp'>, delta?: DiagnosticsDelta): void {
    const diagnosticsNotes = this.formatDeltaComments(delta);
    if (step.envVar) {
      this.envVars.add(step.envVar);
    }

    const entry: RecordedStep = {
      ...step,
      timestamp: new Date().toISOString(),
      diagnosticsNotes: diagnosticsNotes.length ? diagnosticsNotes : undefined,
    };

    this.steps.push(entry);
    if (this.steps.length > MAX_STEPS) {
      this.steps.splice(0, this.steps.length - MAX_STEPS);
    }
  }

  getSteps(): RecordedStep[] {
    return [...this.steps];
  }

  clear(): void {
    this.steps = [];
    this.envVars.clear();
  }

  exportPlaywrightTest(testName = 'recorded Chrome Pilot flow'): string {
    const lines: string[] = [
      `import { test, expect } from '@playwright/test';`,
      '',
    ];

    if (this.envVars.size > 0) {
      lines.push(`// Sensitive fields use environment variables:`);
      for (const envName of this.envVars) {
        lines.push(`//   ${envName}`);
      }
      lines.push('');
    }

    lines.push(`test(${JSON.stringify(testName)}, async ({ page }) => {`);

    for (const step of this.steps) {
      switch (step.kind) {
        case 'goto':
          lines.push(`  await page.goto(${JSON.stringify(step.url || '')});`);
          break;
        case 'reload':
          lines.push(`  await page.reload();`);
          break;
        case 'click':
          lines.push(`  await ${step.locatorCode}.click();`);
          break;
        case 'dblclick':
          lines.push(`  await ${step.locatorCode}.dblclick();`);
          break;
        case 'fill':
          if (step.envVar) {
            lines.push(
              `  await ${step.locatorCode}.fill(process.env.${step.envVar} ?? '');`,
            );
          } else {
            lines.push(`  await ${step.locatorCode}.fill(${JSON.stringify(step.value ?? '')});`);
          }
          break;
        case 'select':
          lines.push(
            `  await ${step.locatorCode}.selectOption(${JSON.stringify(step.value ?? '')});`,
          );
          break;
        case 'key':
          if (step.locatorCode) {
            lines.push(`  await ${step.locatorCode}.press(${JSON.stringify(step.key || '')});`);
          } else {
            lines.push(`  await page.keyboard.press(${JSON.stringify(step.key || '')});`);
          }
          break;
        case 'upload':
          if (step.locatorCode) {
            const filesArg = JSON.stringify(step.files ?? []);
            if (step.uploadStrategy === 'filechooser') {
              lines.push(`  {`);
              lines.push(`    const [fileChooser] = await Promise.all([`);
              lines.push(`      page.waitForEvent('filechooser'),`);
              lines.push(`      ${step.locatorCode}.click(),`);
              lines.push(`    ]);`);
              lines.push(`    await fileChooser.setFiles(${filesArg});`);
              lines.push(`  }`);
            } else if (step.uploadStrategy === 'nested-input') {
              lines.push(
                `  await ${step.locatorCode}.locator('input[type="file"]').first().setInputFiles(${filesArg});`,
              );
            } else {
              lines.push(`  await ${step.locatorCode}.setInputFiles(${filesArg});`);
            }
          }
          break;
        case 'url_assert':
          lines.push(`  await expect(page).toHaveURL(${JSON.stringify(step.url || '')});`);
          break;
        case 'note':
          lines.push(`  // Note: ${step.note || ''}`);
          break;
      }

      if (step.diagnosticsNotes?.length) {
        for (const note of step.diagnosticsNotes) {
          lines.push(`  // ${note}`);
        }
      }
    }

    lines.push(`});`);
    lines.push('');
    return lines.join('\n');
  }

  private formatDeltaComments(delta?: DiagnosticsDelta): string[] {
    if (!delta) return [];
    const notes: string[] = [];
    for (const req of delta.newFailedRequests) {
      notes.push(
        `[NET FAIL] ${req.method} ${req.url} -> ${req.status ?? req.failureText ?? 'failed'}`,
      );
    }
    for (const err of delta.newPageErrors) {
      notes.push(`[PAGE ERROR] ${err.message}`);
    }
    for (const c of delta.newConsoleErrors) {
      notes.push(`[CONSOLE ERROR] ${c.text}`);
    }
    return notes;
  }
}
