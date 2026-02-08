# How to Execute
## compensatory tracking
cd compensatory_tracking_flask
pip install -r requirements.txt
python app.py

Web browser - http://127.0.0.1:5001


## pursuit tracking
cd pursuit_tracking_flask
pip install -r requirements.txt
python app.py

Web browser - http://127.0.0.1:5002


# 사용 방법 (공통)
* Start Block 클릭
* 캔버스 클릭 → pointer lock
* 마우스로 수행
* 블록 종료 시 data/ 폴더에 JSON 로그 저장


# 로그 저장 내용
각 블록마다 JSON이 data/에 저장:
* block_meta: participant_id, duration, difficulty, 파라미터(cfg)
* samples: per-frame error 및 좌표(시간 포함)