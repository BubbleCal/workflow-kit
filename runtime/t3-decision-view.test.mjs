import test from 'node:test';
import assert from 'node:assert/strict';
import {restoreDecisionSelection, decisionVersion, reconcileRows} from '../command-center/public/dashboard.js';

test('layout changes preserve a decision, authority and choice changes replace it', () => {
  const card = {event_key:'decision',project_id:'a',presentation_digest:'v1',options:['Approve']};
  const id = decisionVersion(card,null,false);
  assert.equal(decisionVersion({...card,queue_index:3,slot:'B',replies:[{}]},null,false),id);
  for (const patch of [
    {project_id:'b'}, {event_key:'other'}, {presentation_digest:'v2'}, {options:['Decline']},
    {read_only:true}, {submission:{status:'reserved'}}, {recheck_id:'new'}, {recheck:{answer:'new'}}
  ]) assert.notEqual(decisionVersion({...card,...patch},null,false),id);
  assert.notEqual(decisionVersion(card,{status:'sending'},false),id);
  assert.notEqual(decisionVersion(card,null,true),id);
});

test('a focused row stays attached during insert, reorder and removal, but not revocation', () => {
  const detached = [];
  const parent = {
    children:[],
    insertBefore(node,before) {
      if (node.parentNode) node.remove();
      const index = before ? this.children.indexOf(before) : this.children.length;
      assert(index>=0);
      this.children.splice(index,0,node);
      node.parentNode=this;
    }
  };
  const row = name=>({
    name,
    get nextSibling() { return parent.children[parent.children.indexOf(this)+1] ?? null; },
    remove() {
      detached.push(this.name);
      parent.children.splice(parent.children.indexOf(this),1);
      this.parentNode=null;
    }
  });
  const [note,b,c,news]=['note','b','c','news'].map(row);
  for (const list of [[b,note,c],[news,b,note,c],[news,b,note,c],[c,note,b],[b,c,note],[note,b,c]]) {
    detached.length=0;
    reconcileRows(parent,list,note);
    assert.deepEqual(parent.children.map(n=>n.name),list.map(n=>n.name));
    assert(!detached.includes('note'));
    if (list.includes(news)) assert.deepEqual(detached,[]);
  }
  reconcileRows(parent,[b,c],note);
  assert.equal(note.parentNode,null);
  assert.deepEqual(parent.children,[b,c]);
});

test('replacing the pending feed never exposes an empty list to layout', () => {
  const heights = [];
  const feed = {
    children:[],
    replaceChildren(...rows) {
      this.children = rows;
      heights.push(rows.length);
    },
    insertBefore(node, before) {
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index,0,node);
      node.parentNode = this;
    }
  };
  const row = () => ({
    get nextSibling() { return feed.children[feed.children.indexOf(this)+1] ?? null; },
    remove() {
      feed.children.splice(feed.children.indexOf(this),1);
      heights.push(feed.children.length);
      this.parentNode = null;
    }
  });
  reconcileRows(feed,[row(),row(),row()]);
  const replacement = [row(),row(),row()];
  reconcileRows(feed,replacement);
  assert.deepEqual(feed.children,replacement);
  assert.ok(heights.length && Math.min(...heights)>=replacement.length);
});

test('changing a restored choice keeps the question context and exact draft bound to its version',()=>{
  const state={selections:new Map(),noteEdits:new Map(),draftEdits:new Map()};
  const pick={project_id:'a',event_key:'b',presentation_digest:'v1',choice_num:'2',
    note:'explain first',note_mode:'question',parent_answer_id:'reply',edited_draft:'revised'};
  restoreDecisionSelection(state,'a::b',pick);
  assert.deepEqual(state.selections.get('a::b'),pick);
  state.selections.delete('a::b');
  assert.deepEqual(state.noteEdits.get('a::b'),{digest:'v1',text:'explain first',mode:'question',parent:'reply'});
  assert.deepEqual(state.draftEdits.get('a::b'),{digest:'v1',text:'revised'});
  restoreDecisionSelection(state,'a::b',{...pick,edited_draft:''});
  assert.equal(state.draftEdits.get('a::b').text,'');
  restoreDecisionSelection(state,'other::b',pick);
  assert(!state.selections.has('other::b'));
});
