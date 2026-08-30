import { useEffect, useState } from 'react';
import { useDispatch } from 'react-redux';
import toast from 'react-hot-toast';
import { materializeRequestForFileMode } from 'providers/ReduxStore/slices/collections/actions';

const useFileModeMaterialization = ({ collectionUid, itemUid, fileMode, needsMaterialization }) => {
  const dispatch = useDispatch();
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!fileMode || !needsMaterialization) {
      setError(null);
      return;
    }

    let active = true;
    setError(null);
    dispatch(materializeRequestForFileMode({
      collectionUid,
      itemUid,
      isCancelled: () => !active
    })).catch((materializationError) => {
      if (!active) return;
      setError(materializationError || new Error('File Mode materialization failed'));
      toast.error('Request could not be opened in File Mode');
    });

    return () => {
      active = false;
    };
  }, [attempt, collectionUid, dispatch, fileMode, itemUid, needsMaterialization]);

  return {
    materializationError: error,
    retryMaterialization: () => setAttempt((currentAttempt) => currentAttempt + 1)
  };
};

export default useFileModeMaterialization;
