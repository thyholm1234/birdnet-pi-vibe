FROM python:3.12-slim-bookworm AS models
ARG BIRDNET_PI_REF=a2febea9c278836b7c130b36cf5e5058a0f32248
ADD https://github.com/mcguirepr89/BirdNET-Pi/raw/${BIRDNET_PI_REF}/model/BirdNET_GLOBAL_6K_V2.4_Model_FP16.tflite /models/model.tflite
ADD https://github.com/mcguirepr89/BirdNET-Pi/raw/${BIRDNET_PI_REF}/model/BirdNET_GLOBAL_6K_V2.4_MData_Model_FP16.tflite /models/mdata.tflite
ADD https://github.com/mcguirepr89/BirdNET-Pi/raw/${BIRDNET_PI_REF}/model/labels_nm.zip /tmp/labels_nm.zip
RUN python -c "import zipfile; zipfile.ZipFile('/tmp/labels_nm.zip').extractall('/models/labels')" && ls /models/labels | head -3

FROM python:3.12-slim-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt
COPY --from=models /models /models
COPY analyzer.py /app/analyzer.py
ENV PYTHONUNBUFFERED=1 MODEL_DIR=/models DATA_DIR=/data
WORKDIR /app
CMD ["python", "-u", "/app/analyzer.py"]
