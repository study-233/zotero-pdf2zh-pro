import ast
import hashlib
import logging
import platform
import re
import threading
from collections.abc import Generator

import cv2
import numpy as np
from filelock import FileLock

from babeldoc.docvision.base_doclayout import DocLayoutModel
from babeldoc.docvision.base_doclayout import YoloResult
from babeldoc.format.pdf.document_il.utils.raster_geometry import RasterGeometry
from babeldoc.format.pdf.document_il.utils.raster_geometry import with_target_long_edge

try:
    import onnx
    import onnxruntime
except ImportError as e:
    if "DLL load failed" in str(e):
        raise OSError(
            "Microsoft Visual C++ Redistributable is not installed. "
            "Download it at https://aka.ms/vs/17/release/vc_redist.x64.exe"
        ) from e
    raise
import pymupdf

import babeldoc.format.pdf.document_il.il_version_1
from babeldoc.assets.assets import get_doclayout_onnx_model_path
from babeldoc.const import CACHE_FOLDER

# from huggingface_hub import hf_hub_download

logger = logging.getLogger(__name__)


# 检测操作系统类型
os_name = platform.system()


def _coreml_session(model_bytes):
    # ORT's default key for an in-memory model can miss changes to weights.
    # Isolate compiled graphs by the exact static model, runtime and host.
    digest = hashlib.sha256(model_bytes)
    digest.update(f"|{onnxruntime.__version__}|{platform.machine()}|{platform.release()}".encode())
    directory = CACHE_FOLDER / "models" / "coreml" / digest.hexdigest()
    try:
        directory.mkdir(parents=True, exist_ok=True)
        # A second process must not load a partially compiled graph.
        with FileLock(directory / "compile.lock", timeout=5):
            return onnxruntime.InferenceSession(model_bytes, providers=[
                ("CoreMLExecutionProvider", {"ModelCacheDirectory": str(directory)}),
                "CPUExecutionProvider",
            ])
    except Exception as error:
        # Read-only or corrupt cache, or an older runtime without the option.
        logger.warning("CoreML cache unavailable (%s), retrying without cache", type(error).__name__)
    try:
        return onnxruntime.InferenceSession(model_bytes, providers=[
            "CoreMLExecutionProvider", "CPUExecutionProvider",
        ])
    except Exception as error:
        logger.warning("CoreML initialization failed (%s), using CPU", type(error).__name__)
    return onnxruntime.InferenceSession(model_bytes, providers=["CPUExecutionProvider"])


class OnnxModel(DocLayoutModel):
    _FIXED_IMGSZ = 1024  # fixed input size for static-shape CoreML

    def __init__(self, model_path: str):
        self.model_path = model_path

        model = onnx.load(model_path)
        metadata = {d.key: d.value for d in model.metadata_props}
        self._stride = ast.literal_eval(metadata["stride"])
        self._names = ast.literal_eval(metadata["names"])
        available_providers = onnxruntime.get_available_providers()
        use_coreml = os_name == "Darwin" and any(
            re.match(r"coreml", p, re.IGNORECASE) for p in available_providers
        )
        if use_coreml:
            # Fix input shapes to [1, 3, 1024, 1024] so CoreML can take over
            # 96%+ of the graph nodes (658/681) instead of just 3/823.
            model = self._make_static_model(model, self._FIXED_IMGSZ)
            self.model = _coreml_session(model.SerializeToString())
        else:
            self.model = onnxruntime.InferenceSession(
                model.SerializeToString(), providers=["CPUExecutionProvider"],
            )
        self._using_coreml = use_coreml and "CoreMLExecutionProvider" in self.model.get_providers()
        self.lock = threading.Lock()

    @staticmethod
    def _make_static_model(model, imgsz):
        """Rewrite dynamic input dims to fixed [1, 3, imgsz, imgsz] and run
        shape inference so all intermediate shapes become static."""
        from onnx import shape_inference

        for inp in model.graph.input:
            if inp.name == "images":
                dim = inp.type.tensor_type.shape.dim
                for i, val in enumerate([1, 3, imgsz, imgsz]):
                    dim[i].ClearField("dim_param")
                    dim[i].dim_value = val
        try:
            model = shape_inference.infer_shapes(model)
        except Exception:
            pass  # best-effort; CoreML still benefits from fixed input
        return model

    @staticmethod
    def from_pretrained():
        pth = get_doclayout_onnx_model_path()
        return OnnxModel(pth)

    @property
    def stride(self):
        return self._stride

    def resize_and_pad_image(self, image, new_shape):
        """
        Resize and pad the image to the specified size, ensuring dimensions are multiples of stride.

        Parameters:
        - image: Input image
        - new_shape: Target size (integer or (height, width) tuple)
        - stride: Padding alignment stride, default 32

        Returns:
        - Processed image
        """
        if isinstance(new_shape, int):
            new_shape = (new_shape, new_shape)

        h, w = image.shape[:2]
        new_h, new_w = new_shape

        # Calculate scaling ratio
        r = min(new_h / h, new_w / w)
        resized_h, resized_w = int(round(h * r)), int(round(w * r))

        # Resize image
        image = cv2.resize(
            image,
            (resized_w, resized_h),
            interpolation=cv2.INTER_LINEAR,
        )

        # Pad to full target size (enables static-shape CoreML acceleration)
        pad_w = new_w - resized_w
        pad_h = new_h - resized_h
        top, bottom = pad_h // 2, pad_h - pad_h // 2
        left, right = pad_w // 2, pad_w - pad_w // 2

        # Add padding
        image = cv2.copyMakeBorder(
            image,
            top,
            bottom,
            left,
            right,
            cv2.BORDER_CONSTANT,
            value=(114, 114, 114),
        )

        return image

    def scale_boxes(self, img1_shape, boxes, img0_shape):
        """
        Rescales bounding boxes (in the format of xyxy by default) from the shape of the image they were originally
        specified in (img1_shape) to the shape of a different image (img0_shape).

        Args:
            img1_shape (tuple): The shape of the image that the bounding boxes are for,
                in the format of (height, width).
            boxes (torch.Tensor): the bounding boxes of the objects in the image, in the format of (x1, y1, x2, y2)
            img0_shape (tuple): the shape of the target image, in the format of (height, width).

        Returns:
            boxes (torch.Tensor): The scaled bounding boxes, in the format of (x1, y1, x2, y2)
        """

        # Calculate scaling ratio
        gain = min(img1_shape[0] / img0_shape[0], img1_shape[1] / img0_shape[1])

        # Calculate padding size
        pad_x = round((img1_shape[1] - img0_shape[1] * gain) / 2 - 0.1)
        pad_y = round((img1_shape[0] - img0_shape[0] * gain) / 2 - 0.1)

        # Remove padding and scale boxes
        boxes[..., :4] = (boxes[..., :4] - [pad_x, pad_y, pad_x, pad_y]) / gain
        return boxes

    def predict(
        self,
        image,
        imgsz=800,
        batch_size=16,
        geometry: RasterGeometry | None = None,
        **kwargs,
    ):
        """
        Predict the layout of document pages.

        Args:
            image: A single image or a list of images of document pages.
            imgsz: Resize the image to this size. Must be a multiple of the stride.
            batch_size: Number of images to process in one batch.
            **kwargs: Additional arguments.

        Returns:
            A list of YoloResult objects, one for each input image.
        """
        # Handle single image input
        if isinstance(image, np.ndarray) and len(image.shape) == 3:
            image = [image]

        total_images = len(image)
        results = []
        batch_size = 1

        # Process images in batches
        for i in range(0, total_images, batch_size):
            batch_images = image[i : i + batch_size]
            batch_size_actual = len(batch_images)

            # Calculate target size based on the maximum height in the batch
            max_height = max(img.shape[0] for img in batch_images)
            target_imgsz = 1024

            # Preprocess batch
            processed_batch = []
            orig_shapes = []
            for img in batch_images:
                orig_h, orig_w = img.shape[:2]
                orig_shapes.append((orig_h, orig_w))

                pix = self.resize_and_pad_image(img, new_shape=target_imgsz)
                pix = np.transpose(pix, (2, 0, 1))  # CHW
                pix = pix.astype(np.float32) / 255.0  # Normalize to [0, 1]
                processed_batch.append(pix)

            # Stack batch
            batch_input = np.stack(processed_batch, axis=0)  # BCHW
            new_h, new_w = batch_input.shape[2:]

            # Run inference
            try:
                batch_preds = self.model.run(None, {"images": batch_input})[0]
            except Exception as error:
                if not self._using_coreml:
                    raise
                logger.warning("CoreML inference failed (%s), retrying this page on CPU", type(error).__name__)
                self.model = onnxruntime.InferenceSession(
                    str(self.model_path), providers=["CPUExecutionProvider"],
                )
                self._using_coreml = False
                batch_preds = self.model.run(None, {"images": batch_input})[0]

            # Process each prediction in the batch
            for j in range(batch_size_actual):
                preds = batch_preds[j]
                preds = preds[preds[..., 4] > 0.25]
                if len(preds) > 0:
                    preds[..., :4] = self.scale_boxes(
                        (new_h, new_w),
                        preds[..., :4],
                        orig_shapes[j],
                    )
                    if geometry is not None:
                        preds[..., [0, 2]] = geometry.px_len_to_pt(
                            preds[..., [0, 2]], "x"
                        )
                        preds[..., [1, 3]] = geometry.px_len_to_pt(
                            preds[..., [1, 3]], "y"
                        )
                results.append(YoloResult(boxes_data=preds, names=self._names))

        return results

    def handle_document(
        self,
        pages: list[babeldoc.format.pdf.document_il.il_version_1.Page],
        mupdf_doc: pymupdf.Document,
        translate_config,
        save_debug_image,
    ) -> Generator[
        tuple[babeldoc.format.pdf.document_il.il_version_1.Page, YoloResult], None, None
    ]:
        for page in pages:
            translate_config.raise_if_cancelled()
            with self.lock:
                geometry = with_target_long_edge(
                    mupdf_doc[page.page_number],
                    72,
                    self._FIXED_IMGSZ,
                    normalize_rotation=True,
                )
            image = geometry.image[:, :, ::-1]
            predict_result = self.predict(image, geometry=geometry)[0]
            save_debug_image(
                image,
                predict_result,
                page.page_number + 1,
            )
            yield page, predict_result
