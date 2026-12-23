import test from 'node:test';
import assert from 'node:assert/strict';
import {decisionVersion, reconcileRows} from '../command-center/public/dashboard.js';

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
