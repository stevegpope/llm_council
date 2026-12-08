FROM python:3.12-slim

WORKDIR /app
COPY requirements.txt requirements-web.txt ./
RUN pip install --no-cache-dir -r requirements-web.txt
COPY consensus.py discover_models.py engine.py fanout.py providers.py web_server.py ./
COPY web_ui.html .

ENV WEB_HOST=0.0.0.0 WEB_COOKIE_SECURE=1
EXPOSE 8000
CMD ["python", "web_server.py"]
