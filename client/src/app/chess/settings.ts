import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { SettingsService, type Settings, type SettingsChange } from '../core/settings.service';
import { ChessApiService, errorText } from './chess-api.service';
import { coachChange, readPicks, writePicks, type AssistantInfo, type ModelPick } from './logic/chat';
import type { EngineInfo } from './models';

/**
 * Where games are kept, the chess engine, and the AI coach. The first visit
 * lands here, with only the folder to choose: everything else has a default.
 */
@Component({
  selector: 'app-settings',
  template: `
    <article class="settings">
      @if (settings(); as s) {
        @if (!s.configured) {
          <h1>Welcome to Chess Lab</h1>
          <p>Choose where your games are kept, and you're ready to play.</p>
        } @else {
          <h1>Settings</h1>
        }

        @if (!s.canEdit) {
          <p class="card">Settings can only be seen and changed on the computer Chess Lab runs on.</p>
        } @else {
          <section class="card">
            <h2>Data folder</h2>
            <p class="muted small">
              Your games, their analysis, the coach's answers and your puzzle history are plain files in this folder. Back it up or
              sync it like any other.
            </p>
            <label for="folder">Folder</label>
            <div class="row">
              <input id="folder" type="text" spellcheck="false" [value]="folder()" (input)="folder.set(value($event))" />
              <button type="button" class="primary" [disabled]="saving() || !folder().trim() || folder().trim() === s.dataDir" (click)="saveFolder()">
                {{ s.configured ? 'Change' : 'Use this folder' }}
              </button>
            </div>
            @if (s.missing) {
              <p class="error small">This folder can't be found right now. If it's on another drive, connect it and reload.</p>
            }
            @if (s.configured) {
              <p class="muted small">Changing it doesn't move your games. To keep them, copy the old folder's contents to the new one first.</p>
            }
            @if (folderError()) {
              <p class="error small" role="alert">{{ folderError() }}</p>
            }
          </section>

          <section class="card">
            <h2>Chess engine</h2>
            @for (e of engines(); track e.id) {
              <p>
                @if (e.available) {
                  <span class="ok">✓</span> {{ e.version ?? e.name }}
                } @else {
                  <span class="error">✗ {{ e.name }}: {{ e.error }}</span>
                }
              </p>
            } @empty {
              @if (enginesLoaded()) {
                <p class="error">No chess engine found. Playing, analysis and the coach all need one.</p>
                <p class="small">
                  Install Stockfish, then restart Chess Lab. Windows: <code>winget install Stockfish.Stockfish</code>. macOS:
                  <code>brew install stockfish</code>. Debian or Ubuntu: <code>sudo apt install stockfish</code>.
                </p>
              }
            }
          </section>

          @if (s.configured) {
            <section class="card">
              <h2>AI coach</h2>
              <p class="muted small">
                Stockfish does the analysis and the AI explains it in plain words, so a small model is enough. With none, Stockfish's
                own explanations are used.
              </p>
              <ul class="coaches">
                @for (a of coaches(); track a.id) {
                  <li>
                    <span class="ok">✓</span> {{ a.name }}
                    <span class="tag" [class.away]="a.sendsData">{{ a.sendsData ? 'sends your question and game online' : 'stays on this computer' }}</span>
                    @if (a.models.length > 0) {
                      <div class="pick">
                        <select [attr.aria-label]="'Model for ' + a.name" [disabled]="saving()" (change)="setCoach(a, { model: value($event) || null })">
                          <option value="" [selected]="!a.savedModel">Automatic{{ a.savedModel ? '' : automatic(a) }}</option>
                          @for (m of a.models; track m.id) {
                            <option [value]="m.id" [selected]="m.id === a.savedModel">{{ m.label }}</option>
                          }
                          @if (missing(a)) {
                            <option [value]="a.savedModel" selected>{{ a.savedModel }} (not in its list)</option>
                          }
                        </select>
                        @if (a.efforts.length > 0) {
                          <select [attr.aria-label]="'Effort for ' + a.name" [disabled]="saving()" (change)="setCoach(a, { effort: value($event) || null })">
                            <option value="" [selected]="!a.effort">Automatic effort</option>
                            @for (e of a.efforts; track e) {
                              <option [value]="e" [selected]="e === a.effort">{{ e }} effort</option>
                            }
                          </select>
                        }
                      </div>
                    }
                  </li>
                }
              </ul>
              @if (coachError()) {
                <p class="error small" role="alert">{{ coachError() }}</p>
              }
              <p class="muted small">
                The model chosen here is saved in the settings file and used for every game. You can still pick another one beside a
                question.
              </p>

              <label class="check">
                <input type="checkbox" [checked]="s.local" [disabled]="saving()" (change)="save({ local: checked($event) })" />
                Look for Ollama and LM Studio on this computer
              </label>

              <h3>Another AI server</h3>
              <p class="muted small">Anything that speaks the OpenAI chat API: a hosted service, or a local server on another port.</p>
              <form (submit)="$event.preventDefault(); saveApi()">
                <label for="api-url">Address</label>
                <input id="api-url" type="text" spellcheck="false" placeholder="https://api.example.com/v1" [value]="apiUrl()" (input)="apiUrl.set(value($event))" />
                <label for="api-model">Model</label>
                <input id="api-model" type="text" spellcheck="false" placeholder="a small, cheap one" [value]="apiModel()" (input)="apiModel.set(value($event))" />
                <label for="api-env">Environment variable holding the API key</label>
                <input id="api-env" type="text" spellcheck="false" placeholder="COACH_API_KEY (leave empty if it needs no key)" [value]="apiKeyEnv()" (input)="apiKeyEnv.set(value($event))" />
                <div class="row">
                  <button type="submit" class="primary" [disabled]="saving() || !apiUrl().trim()">Save</button>
                  @if (s.api) {
                    <button type="button" [disabled]="saving()" (click)="removeApi()">Remove</button>
                    <span class="muted small">{{ s.api.hasKey ? 'A key was found.' : 'No key found.' }}</span>
                  }
                </div>
              </form>
              @if (apiError()) {
                <p class="error small" role="alert">{{ apiError() }}</p>
              }
              <p class="muted small">
                The key itself is never typed here. Set the variable, or put <code>apiKey</code> in the settings file, then restart
                Chess Lab.
              </p>
            </section>

            <p class="muted small">Settings file: <code>{{ s.configPath }}</code></p>
          }
        }
      } @else if (loadError()) {
        <p class="error">{{ loadError() }}</p>
      }
    </article>
  `,
  styles: `
    .settings {
      max-width: 720px;
      line-height: 1.5;
    }
    h1 {
      font-size: 1.5rem;
    }
    h2 {
      font-size: 1.1rem;
      margin: 0 0 0.3rem;
    }
    h3 {
      font-size: 0.98rem;
      margin: 1rem 0 0;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1rem 1.1rem;
      margin-bottom: 1rem;
    }
    .card p {
      margin: 0.35rem 0;
    }
    label {
      display: block;
      font-size: 0.88rem;
      margin: 0.6rem 0 0.2rem;
    }
    .check {
      display: flex;
      gap: 0.45rem;
      align-items: center;
    }
    .row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      align-items: center;
    }
    .row input {
      flex: 1 1 16rem;
    }
    form .row {
      margin-top: 0.7rem;
    }
    .coaches {
      list-style: none;
      padding: 0;
      margin: 0.5rem 0;
    }
    .coaches li {
      padding: 0.2rem 0;
    }
    .pick {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin: 0.25rem 0 0.35rem 1.2rem;
    }
    .pick select {
      max-width: 100%;
      font: inherit;
      font-size: 0.88rem;
      padding: 0.3rem 0.4rem;
      color: var(--text);
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
    }
    .tag {
      font-size: 0.75rem;
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 0.05rem 0.5rem;
      color: var(--muted);
      white-space: nowrap;
    }
    .tag.away {
      border-color: var(--border-strong);
      color: var(--text);
    }
    .ok {
      color: #2e9e5b;
    }
    .muted {
      color: var(--muted);
    }
    .small {
      font-size: 0.86rem;
    }
    .error {
      color: var(--danger-text);
    }
    code {
      background: var(--code-bg);
      padding: 0.05rem 0.3rem;
      border-radius: 4px;
      overflow-wrap: anywhere;
    }
  `,
})
export class SettingsPage {
  private readonly store = inject(SettingsService);
  private readonly api = inject(ChessApiService);
  private readonly router = inject(Router);

  readonly settings = this.store.settings;
  readonly loadError = signal<string | null>(null);
  readonly saving = signal(false);
  readonly folder = signal('');
  readonly folderError = signal<string | null>(null);
  readonly apiUrl = signal('');
  readonly apiModel = signal('');
  readonly apiKeyEnv = signal('');
  readonly apiError = signal<string | null>(null);
  readonly coachError = signal<string | null>(null);
  readonly engines = signal<EngineInfo[]>([]);
  readonly enginesLoaded = signal(false);
  private readonly assistants = signal<AssistantInfo[]>([]);
  readonly coaches = computed(() => this.assistants().filter((a) => a.available));

  constructor() {
    this.store.load().subscribe({
      next: (s) => this.fill(s),
      error: (err: unknown) => this.loadError.set(errorText(err)),
    });
    this.api.engines().subscribe({
      next: (r) => {
        this.engines.set(r.engines);
        this.enginesLoaded.set(true);
      },
      error: () => {},
    });
    this.loadCoaches();
  }

  private fill(s: Settings): void {
    this.folder.set(s.dataDir ?? s.suggestedDataDir ?? '');
    this.apiUrl.set(s.api?.baseUrl ?? '');
    this.apiModel.set(s.api?.model ?? '');
    this.apiKeyEnv.set(s.api?.apiKeyEnv ?? '');
  }

  private loadCoaches(): void {
    this.api.assistants().subscribe({ next: (r) => this.assistants.set(r.assistants), error: () => {} });
  }

  saveFolder(): void {
    const first = !this.settings()?.configured;
    this.folderError.set(null);
    this.save({ dataDir: this.folder().trim() }, this.folderError, () => {
      if (first) void this.router.navigate(['/']);
    });
  }

  setCoach(a: AssistantInfo, change: Partial<ModelPick>): void {
    this.coachError.set(null);
    this.save({ coach: coachChange(a, change) }, this.coachError, () => {
      // A model picked beside a question earlier would still win over this one.
      const { [a.id]: _, ...others } = readPicks();
      writePicks(others);
    });
  }

  /** What automatic comes to now: " (Haiku)". */
  automatic(a: AssistantInfo): string {
    const label = a.models.find((m) => m.id === a.model)?.label ?? a.model;
    return label ? ` (${label})` : '';
  }

  /** The saved model is one the coach doesn't list, such as a local model that was removed. */
  missing(a: AssistantInfo): boolean {
    return a.savedModel !== null && !a.models.some((m) => m.id === a.savedModel);
  }

  saveApi(): void {
    this.apiError.set(null);
    this.save(
      { api: { baseUrl: this.apiUrl().trim(), model: this.apiModel().trim() || null, apiKeyEnv: this.apiKeyEnv().trim() || null } },
      this.apiError,
    );
  }

  removeApi(): void {
    this.save({ api: null }, this.apiError);
  }

  save(change: SettingsChange, error = this.apiError, done: () => void = () => {}): void {
    this.saving.set(true);
    this.store.save(change).subscribe({
      next: (s) => {
        this.saving.set(false);
        this.fill(s);
        this.loadCoaches();
        done();
      },
      error: (err: unknown) => {
        this.saving.set(false);
        error.set(errorText(err));
        this.loadCoaches(); // the pickers show what is saved, not what was refused
      },
    });
  }

  value(e: Event): string {
    return (e.target as HTMLInputElement).value;
  }

  checked(e: Event): boolean {
    return (e.target as HTMLInputElement).checked;
  }
}
