import get from 'lodash/get';
import { useTheme } from 'providers/Theme';
import { useDispatch, useSelector } from 'react-redux';
import CodeEditor from './CodeEditor/index';
import { saveFile, toggleFileMode } from 'providers/ReduxStore/slices/collections/actions';
import { IconDeviceFloppy } from '@tabler/icons';
import { updateFileContent } from 'providers/ReduxStore/slices/collections';
import { usePersistedState } from 'hooks/usePersistedState';
import { getRequestFileModeFingerprint, needsRequestFileModeMaterialization } from 'utils/collections';
import useFileModeMaterialization from './hooks/useFileModeMaterialization/index';

const FileEditor = ({ item, collection }) => {
  const dispatch = useDispatch();
  const { displayedTheme, theme } = useTheme();
  const preferences = useSelector((state) => state.app.preferences);
  const [scroll, setScroll] = usePersistedState({ key: `file-mode-scroll-${item.uid}`, default: 0 });
  const content = item.draft ? item.draft.raw : item.raw || '';
  const needsMaterialization = needsRequestFileModeMaterialization(item);
  const { materializationError, retryMaterialization } = useFileModeMaterialization({
    collectionUid: collection.uid,
    itemUid: item.uid,
    fileMode: collection.fileMode,
    needsMaterialization
  });

  if (needsMaterialization) {
    if (materializationError) {
      return (
        <div
          className="flex flex-grow flex-col items-center justify-center gap-3 text-muted"
          data-testid="file-mode-materialization-error"
        >
          <div>File Mode could not prepare this item.</div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn btn-sm"
              data-testid="file-mode-materialization-retry"
              onClick={retryMaterialization}
            >
              Retry
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="file-mode-materialization-exit"
              onClick={() => {
                dispatch(toggleFileMode({
                  collectionUid: collection.uid,
                  itemUid: item.uid,
                  desiredMode: false
                })).catch(() => {});
              }}
            >
              Exit File Mode
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="flex flex-grow items-center justify-center text-muted" data-testid="file-mode-materializing">
        Preparing File Mode...
      </div>
    );
  }

  const onEdit = (value) => {
    dispatch(
      updateFileContent({
        content: value,
        itemUid: item.uid,
        collectionUid: collection.uid,
        structuredFingerprint: getRequestFileModeFingerprint(item)
      })
    );
  };

  const hasChanges = item.draft != null;

  const onSave = () => {
    if (!hasChanges) return;
    dispatch(saveFile(content, item?.uid, collection?.uid)).catch(() => {});
  };

  const _toggleFileMode = () => {
    dispatch(toggleFileMode({
      collectionUid: collection.uid,
      itemUid: item.uid,
      desiredMode: false
    })).catch(() => {});
  };

  const editorMode = item?.type == 'js' ? 'javascript' : item?.type == 'json' ? 'javascript' : 'application/text';

  return (
    <div className="flex flex-grow relative h-full" data-testid="file-mode-editor">
      <CodeEditor
        collection={collection}
        theme={displayedTheme}
        value={content}
        onEdit={onEdit}
        onSave={onSave}
        toggleFileMode={_toggleFileMode}
        mode={editorMode}
        font={get(preferences, 'font.codeFont', 'default')}
        initialScroll={scroll}
        onScroll={setScroll}
      />
      <IconDeviceFloppy
        data-testid="file-mode-save"
        onClick={onSave}
        color={hasChanges ? theme.draftColor : theme.requestTabs.icon.color}
        strokeWidth={1.5}
        size={22}
        className={`absolute right-0 top-0 m-4 ${
          hasChanges ? 'cursor-pointer opacity-100' : 'cursor-default opacity-50'
        }`}
      />
    </div>
  );
};

export default FileEditor;
