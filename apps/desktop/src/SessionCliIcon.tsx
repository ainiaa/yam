// Author: Jeff.Liu.
import {Terminal} from 'lucide-react';
import {t} from './i18n';
// Tauri allows same-origin and blob images. Keep these marks as packaged files.
import antigravity from './assets/cli/antigravity.svg?no-inline';
import claude from './assets/cli/claude.png?no-inline';
import codexDark from './assets/cli/codex-dark.png?no-inline';
import codexLight from './assets/cli/codex-light.png?no-inline';
import gemini from './assets/cli/gemini.svg?no-inline';
import openCodeDark from './assets/cli/opencode-dark.svg?no-inline';
import openCodeLight from './assets/cli/opencode-light.svg?no-inline';
import pi from './assets/cli/pi.svg?no-inline';
import omp from './assets/cli/omp.svg?no-inline';
import dsh from './assets/cli/dsh.svg?no-inline';

type CliBrand={name:string;icon?:string;light?:string;iconClass?:string};
const cliBrands:Record<string,CliBrand>={
 codex:{name:'Codex',icon:codexDark,light:codexLight},
 claude:{name:'Claude Code',icon:claude},
 agy:{name:'Google Antigravity',icon:antigravity},
 gemini:{name:'Gemini CLI',icon:gemini},
 opencode:{name:'OpenCode',icon:openCodeDark,light:openCodeLight},
 pi:{name:'Pi',icon:pi},
 omp:{name:'OMP',icon:omp,iconClass:'cli-mark-on-dark'},
 dsh:{name:'DeepSeek Harness (dsh)',icon:dsh,iconClass:'cli-mark-monochrome'},
};

function cliBrand(adapter?:string|null){
 return adapter&&Object.prototype.hasOwnProperty.call(cliBrands,adapter)?cliBrands[adapter]:undefined;
}

export function sessionCliName(adapter?:string|null){
 return cliBrand(adapter)?.name??t('Terminal');
}

export function SessionCliIcon({adapter,decorative=false}:{adapter?:string|null;decorative?:boolean}) {
 const brand=cliBrand(adapter),name=brand?.name??t('Terminal');
 return <span className="session-cli-icon" aria-hidden={decorative||undefined} role={decorative?undefined:'img'} aria-label={decorative?undefined:name} title={decorative?undefined:name}>
  {brand?.icon?<>
   <img className={brand.light?'cli-mark-dark':brand.iconClass} src={brand.icon} width={15} height={15} alt=""/>
   {brand.light&&<img className="cli-mark-light" src={brand.light} width={15} height={15} alt=""/>}
  </>:<Terminal aria-hidden="true" size={14}/>}
 </span>;
}
