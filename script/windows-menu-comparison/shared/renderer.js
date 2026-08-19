const task = document.querySelector('#task');
const activity = document.querySelector('#activity');

document.querySelector('#add').addEventListener('click', () => {
  const item = document.createElement('li');
  item.textContent = task.value.trim() || 'Untitled activity';
  activity.append(item);
  task.select();
});

window.shellPoc?.onSelectedFile((file) => {
  const item = document.createElement('li');
  item.textContent = `Selected file: ${file}`;
  activity.append(item);
});

document.title = 'POC_CONTENT_READY';
