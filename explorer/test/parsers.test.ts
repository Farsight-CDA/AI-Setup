import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStatus } from '../src/git.ts';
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

test('parseStatus counts staged and unstaged files, a restaged edit on both sides', () => {
	const output = ['M  staged.ts', ' M edited.ts', 'MM both.ts', 'A  added.ts', ' D deleted.ts', '?? new.ts', ''].join('\0');
	assert.deepEqual(parseStatus(output), { staged: 3, unstaged: 4 });
	assert.deepEqual(parseStatus(''), { staged: 0, unstaged: 0 });
});
