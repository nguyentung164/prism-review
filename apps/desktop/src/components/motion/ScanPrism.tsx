import { useId } from 'react';

interface ScanPrismProps {
  step: number;
  state: 'running' | 'paused' | 'error' | 'complete';
}

const routes = [
  'M17 95H103L185 144',
  'M38 175H113L185 144',
  'M204 144H398',
  'M243 144L349 77H412',
  'M243 144L352 215H412'
];

export function ScanPrism({ step, state }: ScanPrismProps) {
  const id = useId();
  const fill = (name: string) => `url(#${id}-${name})`;

  return (
    <svg
      aria-hidden="true"
      className="scan-prism"
      viewBox="0 0 440 270"
      fill="none"
      data-state={state}
    >
      <defs>
        <linearGradient id={`${id}-glass`} x2=".6" y2="1">
          <stop stopColor="#eee6ff" />
          <stop offset=".42" stopColor="#a487ff" />
          <stop offset="1" stopColor="#4436ad" />
        </linearGradient>
        <linearGradient id={`${id}-facet`} x2=".6" y2="1">
          <stop stopColor="#efbaff" />
          <stop offset=".54" stopColor="#7766ee" />
          <stop offset="1" stopColor="#51e9f8" />
        </linearGradient>
        <linearGradient id={`${id}-spectrum`}>
          <stop stopColor="#bf8aff" stopOpacity=".57" />
          <stop offset="1" stopColor="#62eefe" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`${id}-pool`}>
          <stop stopColor="#8c6bff" stopOpacity=".55" />
          <stop offset="1" stopColor="#7861f0" stopOpacity="0" />
        </radialGradient>
      </defs>

      <ellipse cx="227" cy="150" rx="193" ry="109" fill={fill('pool')} />
      <g className="scan-prism-orbit" stroke="currentColor">
        <ellipse cx="225" cy="144" rx="169" ry="74" transform="rotate(-19 225 144)" opacity=".4" />
        <ellipse cx="225" cy="144" rx="158" ry="66" transform="rotate(17 225 144)" opacity=".5" strokeDasharray="2 6" />
        <circle cx="66" cy="184" r="4" fill="currentColor" />
        <circle cx="384" cy="104" r="3" fill="currentColor" />
      </g>
      <path d="M111 215L226 185L339 215L226 248Z" fill={fill('pool')} stroke="#8d7bff" strokeOpacity=".55" />
      <path d="M132 215L226 192L318 215L226 239Z" stroke="#5689ee" strokeOpacity=".65" strokeDasharray="3 5" />
      <path d="M242 144L412 77V215Z" fill={fill('spectrum')} opacity={step >= 2 ? '.48' : '.16'} />
      {routes.map((path, index) => (
        <g key={path}>
          <path d={path} stroke="currentColor" opacity={index <= step ? '.65' : '.22'} />
          {index === step && state === 'running' && (
            <path className="scan-prism-signal" d={path} pathLength="100" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
          )}
        </g>
      ))}
      <g className="scan-prism-glass" strokeLinejoin="round">
        <path d="M219 38L313 198L270 226H133Z" fill={fill('glass')} stroke="#c9bcff" strokeWidth="1.5" />
        <path d="M219 38L313 198L270 226Z" fill={fill('facet')} stroke="#b6e8ff" strokeWidth="1.5" />
        <path d="M219 38L199 187L133 226Z" fill="#e6d8ff" opacity=".42" />
        <path d="M133 226L199 187L270 226Z" fill="#7bcbff" opacity=".44" />
        <path d="M219 38L280 166L313 198Z" fill="#f5ccff" opacity=".43" />
        <path d="M133 226L199 187L280 166L313 198M219 38L199 187M199 187L270 226" stroke="#f5f0ff" opacity=".58" />
        <path d="M141 222L220 49L267 222Z" stroke="#f5edff" opacity=".67" />
        {state === 'complete' ? (
          <path className="scan-prism-check" pathLength="1" d="M186 142L204 159L238 123" stroke="white" strokeWidth="5" strokeLinecap="round" />
        ) : (
          <path d="M199 127L181 143L199 158M226 127L244 143L226 158M219 119L205 167" stroke="white" strokeWidth="4" strokeLinecap="round" />
        )}
        <path d="M219 27Q219 37 230 38Q220 39 219 49Q218 39 208 38Q218 37 219 27Z" fill="#fff" />
      </g>
      <g className="scan-prism-nodes" stroke="currentColor">
        <circle cx="17" cy="95" r="4" /><circle cx="38" cy="175" r="4" />
        <circle cx="398" cy="144" r="4" /><circle cx="412" cy="77" r="4" />
        <circle cx="412" cy="215" r="4" />
      </g>
    </svg>
  );
}
