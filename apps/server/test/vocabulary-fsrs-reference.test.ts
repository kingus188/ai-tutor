import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { schedule,type MemoryState } from '../src/modules/vocabulary/fsrs';
interface ReferenceCard {state:1|2|3;step:number|null;stability:number|null;difficulty:number|null;due:string;last_review:string|null;reps:number;lapses:number;}
const vectors=JSON.parse(readFileSync(new URL('./fixtures/fsrs-vectors.json',import.meta.url),'utf8')) as {cases:{name:string;rating:1|2|3|4;review_datetime:string;card:ReferenceCard;expected:ReferenceCard}[]};
for(const vector of vectors.cases)test(`py-fsrs 6.3.2 exact numerical reference: ${vector.name}`,()=>{
  const now=Date.parse(vector.review_datetime),last=vector.card.last_review===null?null:Date.parse(vector.card.last_review);
  const lapse=vector.rating===1&&vector.card.state===2?1:0;
  const input:MemoryState={state:vector.card.stability===null?0:vector.card.state,learningStep:vector.card.step,stability:vector.card.stability,difficulty:vector.card.difficulty,due:Date.parse(vector.card.due),lastReviewedAt:last,reps:vector.expected.reps-1,lapses:vector.expected.lapses-lapse};
  const before=JSON.stringify(input),result=schedule(input,vector.rating,now);
  assert.equal(JSON.stringify(input),before);
  assert.equal(result.state,vector.expected.state);assert.equal(result.learningStep,vector.expected.step);
  assert.ok(Math.abs(result.stability!-vector.expected.stability!)<=1e-6,`stability: ${result.stability} vs ${vector.expected.stability}`);
  assert.ok(Math.abs(result.difficulty!-vector.expected.difficulty!)<=1e-6,`difficulty: ${result.difficulty} vs ${vector.expected.difficulty}`);
  assert.equal(result.due,Date.parse(vector.expected.due));assert.equal(result.reps,vector.expected.reps);assert.equal(result.lapses,vector.expected.lapses);
});
