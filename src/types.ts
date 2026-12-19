export type AriaRole =
  | 'alert'
  | 'alertdialog'
  | 'application'
  | 'article'
  | 'banner'
  | 'blockquote'
  | 'button'
  | 'caption'
  | 'cell'
  | 'checkbox'
  | 'code'
  | 'columnheader'
  | 'combobox'
  | 'complementary'
  | 'contentinfo'
  | 'definition'
  | 'deletion'
  | 'dialog'
  | 'directory'
  | 'document'
  | 'emphasis'
  | 'feed'
  | 'figure'
  | 'form'
  | 'generic'
  | 'grid'
  | 'gridcell'
  | 'group'
  | 'heading'
  | 'img'
  | 'insertion'
  | 'link'
  | 'list'
  | 'listbox'
  | 'listitem'
  | 'log'
  | 'main'
  | 'marquee'
  | 'math'
  | 'meter'
  | 'menu'
  | 'menubar'
  | 'menuitem'
  | 'menuitemcheckbox'
  | 'menuitemradio'
  | 'navigation'
  | 'none'
  | 'note'
  | 'option'
  | 'paragraph'
  | 'presentation'
  | 'progressbar'
  | 'radio'
  | 'radiogroup'
  | 'region'
  | 'row'
  | 'rowgroup'
  | 'rowheader'
  | 'scrollbar'
  | 'search'
  | 'searchbox'
  | 'separator'
  | 'slider'
  | 'spinbutton'
  | 'status'
  | 'strong'
  | 'subscript'
  | 'superscript'
  | 'switch'
  | 'tab'
  | 'table'
  | 'tablist'
  | 'tabpanel'
  | 'term'
  | 'textbox'
  | 'time'
  | 'timer'
  | 'toolbar'
  | 'tooltip'
  | 'tree'
  | 'treegrid'
  | 'treeitem';

export interface LocatorSpec {
  ref?: string;
  selector?: string;
  role?: AriaRole;
  name?: string;
  label?: string;
  placeholder?: string;
  text?: string;
  testId?: string;
  exact?: boolean;
  nth?: number;
  frame?: string;
}

export interface DialogRecord {
  timestamp: string;
  type: string;
  message: string;
  action: 'accepted' | 'dismissed';
  promptText?: string;
}

export interface DialogPolicy {
  mode: 'accept' | 'dismiss';
  promptText?: string;
}

export interface ConsoleRecord {
  timestamp: string;
  type: string;
  text: string;
  url?: string;
}

export interface PageErrorRecord {
  timestamp: string;
  message: string;
  stack?: string;
}

export interface NetworkRecord {
  timestamp: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  ok: boolean;
  failureText?: string;
  responseBody?: string;
}

export interface RefEntry {
  code: string;
  fallbackSpec: LocatorSpec;
}

export interface DownloadRecord {
  timestamp: string;
  suggestedFilename: string;
  url: string;
  savedPath?: string;
  bytes?: number;
  failure?: string;
}

export interface DiagnosticsDelta {
  newConsoleErrors: ConsoleRecord[];
  newPageErrors: PageErrorRecord[];
  newFailedRequests: NetworkRecord[];
  newDownloads?: DownloadRecord[];
}

export interface ActionFeedback {
  ok: boolean;
  tabId: string;
  url: string;
  urlChanged: boolean;
  previousUrl?: string;
  diagnostics: DiagnosticsDelta;
}

export interface NetworkMockRule {
  id: string;
  urlPattern: string;
  method?: string;
  status?: number;
  contentType?: string;
  body?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  abort?: boolean;
}

export interface RecordedStep {
  timestamp: string;
  kind: 'goto' | 'reload' | 'click' | 'dblclick' | 'fill' | 'select' | 'key' | 'upload' | 'note' | 'url_assert';
  locatorCode?: string;
  value?: string;
  files?: string[];
  uploadStrategy?: 'direct-input' | 'nested-input' | 'filechooser' | 'dropzone';
  envVar?: string;
  url?: string;
  key?: string;
  note?: string;
  diagnosticsNotes?: string[];
}

export interface RectBox {
  x: number;
  y: number;
  width: number;
  height: number;
}
