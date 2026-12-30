import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cycleTab, defaultTab, keyAction, preselect, recentTab, tabIds } from '../src/picker/navigation.ts';

const owners = [
	{ name: 'a', repos: [{ path: '/a/1' }, { path: '/a/2' }] },
	{ name: 'b', repos: [{ path: '/b/1' }] }
];

test('tabs are Recent, if any, then owners; the open repository picks the first', () => {
	const tabs = tabIds(owners, true);
	assert.deepEqual(tabs, [recentTab, 'a', 'b']);
	assert.deepEqual(tabIds(owners, false), ['a', 'b']);
	assert.equal(defaultTab(tabs, owners, '/b/1'), 'b');
	assert.equal(defaultTab(tabs, owners, undefined), recentTab);
});

test('cycleTab wraps around both ways', () => {
	const tabs = [recentTab, 'a', 'b'];
	assert.equal(cycleTab(tabs, 'b', 1), recentTab);
	assert.equal(cycleTab(tabs, recentTab, -1), 'b');
	assert.equal(cycleTab([], 'a', 1), undefined);
});

test('preselect: the open repository, but on Recent the last other one', () => {
	const recent = [{ path: '/b/1' }, { path: '/a/2' }];
	assert.equal(preselect(recentTab, recent, '/b/1'), 1);
	assert.equal(preselect('a', owners[0]!.repos, '/a/2'), 1);
	assert.equal(preselect('b', owners[1]!.repos, '/a/2'), 0);
});

test('keyAction matches the quick pick keys', () => {
	const key = (value: string, modifiers: Partial<{ shiftKey: boolean; ctrlKey: boolean }> = {}) =>
		keyAction({ key: value, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...modifiers });
	assert.equal(key('Tab'), 'nextTab');
	assert.equal(key('Tab', { shiftKey: true }), 'previousTab');
	assert.equal(key('Enter', { ctrlKey: true }), 'openInNewWindow');
	assert.equal(key('ArrowLeft'), undefined);
	assert.equal(key('Escape'), 'close');
});
