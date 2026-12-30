import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hue, initials } from '../src/badge.ts';
import { parseStatus } from '../src/git.ts';
import { IgnoreIndex } from '../src/ignoreIndex.ts';
import { parseHead } from '../src/repos.ts';
import { countProjects, parseSlnx } from '../src/slnx.ts';

test('parseSlnx builds nested folders from absolute folder names', () => {
	const root = parseSlnx(`
<Solution>
  <!-- <Project Path="commented/Out.csproj" /> -->
  <Folder Name="/Solution Items/">
    <File Path=".editorconfig" />
  </Folder>
  <Folder Name="/src/" />
  <Folder Name="/src/modules/">
    <Project Path="src\\modules\\A.csproj">
      <BuildType Project="Release" />
    </Project>
  </Folder>
  <Project Path="src/Core/Core.csproj" />
  <Project Path="src/R&amp;D/RnD.csproj" />
</Solution>`);

	assert.deepEqual(
		root.folders.map((folder) => folder.name),
		['Solution Items', 'src']
	);
	assert.deepEqual(root.folders[0].items, [{ kind: 'file', path: '.editorconfig' }]);
	assert.deepEqual(root.folders[1].folders[0], {
		name: 'modules',
		folders: [],
		items: [{ kind: 'project', path: 'src/modules/A.csproj' }]
	});
	assert.deepEqual(root.items, [
		{ kind: 'project', path: 'src/Core/Core.csproj' },
		{ kind: 'project', path: 'src/R&D/RnD.csproj' }
	]);
	assert.equal(countProjects(root), 3);
});

test('parseSlnx keeps projects with > in their path', () => {
	const root = parseSlnx(`<Solution><Project Path="Build>Tests/Build>Tests.csproj" /><File Path='a>b.txt'/></Solution>`);
	assert.deepEqual(root.items, [
		{ kind: 'project', path: 'Build>Tests/Build>Tests.csproj' },
		{ kind: 'file', path: 'a>b.txt' }
	]);
});

test('parseHead reads the branch or a short commit for a detached HEAD', () => {
	assert.equal(parseHead('ref: refs/heads/main\n'), 'main');
	assert.equal(parseHead('ref: refs/heads/feature/picker\n'), 'feature/picker');
	assert.equal(parseHead('0123456789abcdef0123456789abcdef01234567\n'), '0123456');
	assert.equal(parseHead(''), undefined);
});

test('initials uses word, camel-case and separator boundaries', () => {
	assert.equal(initials('OrderService'), 'OS');
	assert.equal(initials('Web-Server-Setup'), 'WS');
	assert.equal(initials('Shop.API'), 'SA');
	assert.equal(initials('AIHelper'), 'AH');
	assert.equal(initials('DataTools.Net'), 'DT');
	assert.equal(initials('library'), 'Li');
	assert.equal(initials('Website'), 'We');
});

test('hue is stable and in range', () => {
	assert.equal(hue('OrderService'), hue('OrderService'));
	assert.ok(hue('OrderService') >= 0 && hue('OrderService') < 360);
	assert.notEqual(hue('OrderService'), hue('Website'));
});

test('IgnoreIndex matches ignored paths and their descendants', () => {
	const index = IgnoreIndex.parse('bin/\0src/App/obj/\0notes.log\0');
	assert.equal(index.isIgnored('bin'), true);
	assert.equal(index.isIgnored('bin/Debug/app.dll'), true);
	assert.equal(index.isIgnored('src/App/obj/project.assets.json'), true);
	assert.equal(index.isIgnored('notes.log'), true);
	assert.equal(index.isIgnored('src/App'), false);
	assert.equal(index.isIgnored('binary'), false);
	assert.equal(index.isIgnored(undefined), false);
});

test('parseStatus counts staged and unstaged files, a restaged edit on both sides', () => {
	const output = ['M  staged.ts', ' M edited.ts', 'MM both.ts', 'A  added.ts', ' D deleted.ts', '?? new.ts', ''].join('\0');
	assert.deepEqual(parseStatus(output), { staged: 3, unstaged: 4 });
	assert.deepEqual(parseStatus(''), { staged: 0, unstaged: 0 });
});
