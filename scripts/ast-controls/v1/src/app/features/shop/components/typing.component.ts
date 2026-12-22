import { ChangeDetectionStrategy, Component } from '@angular/core';

type Company = { any: string };
interface Flags { anyMatch: boolean }

@Component({
  selector: 'app-typing',
  standalone: true,
  template: '',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TypingComponent {
  // Accepts any value: any is only mentioned in this comment
  readonly label = 'value: any';
  readonly code = 'console.log(1)';
  readonly company: Company = { any: 'x' };
  readonly flags: Flags = { anyMatch: [1].some(Boolean) };
  raw: any = null; //! ts-explicit-any-or-ignore
  readonly map = new Map<string, any>(); //! ts-explicit-any-or-ignore
  readonly list: Array<unknown> = [];

  parse(input: unknown): string {
    // console.log(input) was removed
    if (typeof input === 'string') return input;
    console.log(input); //! ts-console-log
    console.error('unexpected input');
    return String(input as any); //! ts-explicit-any-or-ignore
  }

  legacy(): number {
    // @ts-ignore //! ts-explicit-any-or-ignore
    return this.parse(1);
  }
}
