import type { Brain } from '../shared/brain-api';
import { understand } from './understand';
import { readReport } from './report';
import { findTheft } from './find-theft';
import { judgeClaim } from './judge-claim';
import { investigate } from './investigate';
import { takeSecondLook } from './second-look';
import { choosePolicy } from './policy';
import { planFreeze, planConfirm } from './plan-freeze';
import { judgeIdentity } from './identity';
import { judgeRelease } from './release';
import { readRuleChange } from './rule-change';
import { selectKnowledge, answerQuestion } from './knowledge';
import { writeClosing } from './writing';

export const brain: Brain = {
  understand,
  readReport,
  findTheft,
  judgeClaim,
  investigate,
  takeSecondLook,
  choosePolicy,
  planFreeze,
  planConfirm,
  judgeIdentity,
  judgeRelease,
  readRuleChange,
  selectKnowledge,
  answerQuestion,
  writeClosing,
};
